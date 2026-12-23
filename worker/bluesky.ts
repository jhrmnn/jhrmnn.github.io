// Keep the Bluesky account @jan.hrmnn.net like the site, through its own server
// (pds/). Each run compares the deployed post records (/feed.json) and profile
// (/profile.json, see personal.py) with what's there, and evens them out:
//
//   a note without a post                -> post it, dated like the note: in full
//                                           if it fits, otherwise an excerpt with
//                                           a link card
//   a post that differs from its note    -> delete it and post it again, unless
//                                           someone has reacted to it
//   a post whose note isn't deployed     -> delete it
//   a profile that differs (name, bio,   -> correct it
//   pronouns, picture, links, pin)
//
// Bluesky shows an edit only within five minutes of posting, hence deleting. That
// costs the post its likes and replies, so a post that has any is left as it is.
// check-bluesky.mjs reports it after a deploy.
//
// Nothing is remembered in between. A post made here names its note in NOTE_URL,
// which also keeps posts written in the app out of this.

import { sha256 } from './keys.ts';
import { type Env, type Json, USER_AGENT, readAsset } from './types.ts';

const POST = 'app.bsky.feed.post';
const PROFILE = 'app.bsky.actor.profile';
const LINK = 'app.bsky.actor.link';
// An extra field in the post's record, which Bluesky ignores.
const NOTE_URL = 'hrmnnNoteUrl';
// Bluesky's public API, for what it shows and how people reacted.
const APPVIEW = 'https://public.api.bsky.app';
const MAX_GRAPHEMES = 300;
const TIMEOUT_MS = 15_000;
// Any fixed date, so that a link's record depends on nothing but its URL.
const LINK_DATE = '2026-12-23T00:00:00.000Z';

export interface BlueskyReport {
  posted: number;
  replaced: number;
  deleted: number;
  profile: number; // 1 if it was corrected
  kept: number; // posts that differ from their note, but have reactions
  waiting: number; // for the app password, or for the next run after an error
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
// The first `n` characters as a reader counts them, without going through the
// rest: CPU time is limited (10 ms per run on Workers Free).
function first(text: string, n: number): string {
  let end = 0;
  for (const { index, segment } of segmenter.segment(text)) {
    if (n-- === 0) break;
    end = index + segment.length;
  }
  return text.slice(0, end);
}

// Where a sentence ends: before a new line, or a space and a capital letter (so
// not after "e.g.").
const SENTENCE_END = /[.!?…][”’")\]]*(?=\s*\n|\s+[“‘"(\[]*\p{Lu})/gu;
const MORE = ' […]';
const MIN_EXCERPT = 100;

// The start of a text that's too long: as many whole sentences as fit, or if
// that leaves next to nothing, as many words.
export function excerpt(text: string): string {
  const { length } = first(text, MAX_GRAPHEMES - MORE.length);
  // Not through the whole text, for the same reason; the rest is what a match looks ahead to.
  const ends = [...text.slice(0, length + 20).matchAll(SENTENCE_END)].map((m) => m.index + m[0].length).filter((end) => end <= length);
  const end = ends.at(-1) ?? 0;
  if (end >= MIN_EXCERPT) return text.slice(0, end) + MORE;
  return first(text, MAX_GRAPHEMES - 1).replace(/\s+\S*$/, '').replace(/[\s,;:–—-]+$/, '') + '…';
}

// The Bluesky post for a note's record (posts.py).
export function blueskyPost(record: Json): Json {
  const full = record.title ? `${record.title}\n\n${record.content_text}` : record.content_text;
  const fits = first(full, MAX_GRAPHEMES) === full;
  // Plain text loses links and images, so those notes link to the page too.
  const complete = fits && !/<(a|img)\s/.test(record.content_html);
  return {
    $type: POST,
    text: fits ? full : excerpt(record.content_text),
    ...(complete
      ? {}
      : {
          embed: {
            $type: 'app.bsky.embed.external',
            external: {
              uri: record.url,
              title: record.title ?? 'Read the full note',
              description: record.title ? 'Read the full note' : '',
            },
          },
        }),
    langs: ['en'],
    createdAt: new Date(record.date_published).toISOString(),
    [NOTE_URL]: record.url,
  };
}

// A record's key, a timestamp id (https://atproto.com/specs/tid). Derived from
// what the record is for, so overlapping runs write the same one rather than two.
async function timestampId(id: string, date: string): Promise<string> {
  const hash = new DataView((await sha256(id)).buffer);
  const micros = BigInt(Date.parse(date)) * 1000n + BigInt(hash.getUint32(0) % 1000);
  let bits = (micros << 10n) | BigInt(hash.getUint32(4) % 1024);
  let key = '';
  for (let i = 0; i < 13; i++, bits >>= 5n) key = '234567abcdefghijklmnopqrstuvwxyz'[Number(bits & 31n)] + key;
  return key;
}

export function recordKey(record: Json): Promise<string> {
  return timestampId(record.id, record.date_published);
}

// ------------------------------------------------------- what should be there

export interface Site {
  notes: Json[];
  profile: Json;
}

export async function readSite(read: (path: string) => Promise<Json | null>): Promise<Site> {
  const [feed, profile] = await Promise.all([read('/feed.json'), read('/profile.json')]);
  if (!Array.isArray(feed?.items) || !profile) throw new Error('/feed.json or /profile.json not deployed');
  return { notes: feed.items, profile };
}

// --------------------------------------------------------- what's there

type Server = Pick<Env, 'BLUESKY_DID' | 'BLUESKY_PDS'>;

export interface Stored {
  uri: string;
  cid: string; // changes with the contents
  value: Json;
}

export interface Account {
  posts: Stored[]; // those made here
  links: Stored[];
  profile?: Stored;
}

async function call(url: string, init: RequestInit = {}): Promise<Json> {
  const res = await fetch(url, {
    ...init,
    headers: { 'user-agent': USER_AGENT, ...init.headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const method = new URL(url).pathname.replace('/xrpc/', '');
  if (!res.ok) throw new Error(`${method}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function list(env: Server, collection: string): Promise<Stored[]> {
  const found: Stored[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ repo: env.BLUESKY_DID, collection, limit: '100', ...(cursor ? { cursor } : {}) });
    const page = await call(`${env.BLUESKY_PDS}/xrpc/com.atproto.repo.listRecords?${query}`);
    found.push(...page.records);
    cursor = page.cursor;
  } while (cursor);
  return found;
}

// The account's latest likes, newest first, and whether there are older ones.
export async function recentLikes(env: Server): Promise<{ likes: Stored[]; more: boolean }> {
  const query = new URLSearchParams({ repo: env.BLUESKY_DID, collection: 'app.bsky.feed.like', limit: '100' });
  const page = await call(`${env.BLUESKY_PDS}/xrpc/com.atproto.repo.listRecords?${query}`);
  return { likes: page.records, more: !!page.cursor };
}

export async function readAccount(env: Server): Promise<Account> {
  const [posts, links, profiles] = await Promise.all([POST, LINK, PROFILE].map((c) => list(env, c)));
  return { posts: posts.filter((p) => p.value[NOTE_URL]), links, profile: profiles[0] };
}

// Ask Bluesky's public API.
export function appview(method: string, params: ConstructorParameters<typeof URLSearchParams>[0]): Promise<Json> {
  return call(`${APPVIEW}/xrpc/${method}?${new URLSearchParams(params)}`);
}

// Posts as Bluesky shows them, by URI. One it doesn't have is left out.
export async function shownPosts(uris: string[]): Promise<Map<string, Json>> {
  const shown = new Map<string, Json>();
  for (let i = 0; i < uris.length; i += 25) {
    const { posts } = await appview('app.bsky.feed.getPosts', uris.slice(i, i + 25).map((uri) => ['uris', uri]));
    for (const p of posts) shown.set(p.uri, p);
  }
  return shown;
}

export function shownProfile(did: string): Promise<Json> {
  return appview('app.bsky.actor.getProfile', { actor: did });
}

export function hasReactions(shown: Json): boolean {
  return ['likeCount', 'replyCount', 'repostCount', 'quoteCount'].some((count) => shown[count] > 0);
}

// ------------------------------------------------------------ the difference

// Whether two JSON values are the same, whatever the order of their keys.
export function same(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => same(a[key], b[key]));
}

// Whether a post says what its note does. Not whether the date is the same: that
// comes from git, so a build without the full history would replace every post.
function isPostOf(note: Json, post: Json): boolean {
  return same({ ...post, createdAt: null }, { ...blueskyPost(note), createdAt: null });
}

export function comparePosts(notes: Json[], posts: Stored[]) {
  const postOf = new Map(posts.map((p) => [p.value[NOTE_URL], p]));
  const deployed = new Set(notes.map((r) => r.url));
  const oldestFirst = [...notes].reverse();
  return {
    missing: oldestFirst.filter((r) => !postOf.has(r.url)),
    changed: oldestFirst.flatMap((note) => {
      const old = postOf.get(note.url);
      return old && !isPostOf(note, old.value) ? [{ note, old }] : [];
    }),
    orphaned: posts.filter((p) => !deployed.has(p.value[NOTE_URL]) || postOf.get(p.value[NOTE_URL]) !== p),
  };
}

const keyOf = (stored: Stored) => stored.uri.split('/').pop()!;
const refTo = ({ uri, cid }: Stored) => ({ uri, cid });

function linkRecords(profile: Json): Promise<{ key: string; value: Json }[]> {
  return Promise.all(
    profile.links.map(async (url: string) => ({
      key: await timestampId(url, LINK_DATE),
      value: { $type: LINK, url, title: url.replace(/^https?:\/\//, '').replace(/\/$/, ''), createdAt: LINK_DATE },
    })),
  );
}

// The profile's record as it should be, and what else that takes. It refers to
// exact versions of the links and the pinned post, which are records of their own.
export async function compareProfile({ profile }: Site, account: Account) {
  const links = (await linkRecords(profile)).map((link) => ({
    ...link,
    stored: account.links.find((s) => keyOf(s) === link.key && same(s.value, link.value)),
  }));
  const missingLinks = links.filter((l) => !l.stored);
  const extraLinks = account.links.filter((s) => !links.some((l) => l.key === keyOf(s)));

  const current = account.profile?.value;
  const pinned = account.posts.find((p) => p.value[NOTE_URL] === profile.pinned);
  const { cid, type, size } = profile.picture;
  const record: Json = {
    ...current, // whatever else Bluesky may keep there
    $type: PROFILE,
    displayName: profile.name,
    description: profile.bio,
    pronouns: profile.pronouns ?? undefined,
    avatar: { $type: 'blob', ref: { $link: cid }, mimeType: type, size },
    links: links.flatMap((l) => (l.stored ? [refTo(l.stored)] : [])),
    // Until the post to pin is there, the pin stays.
    pinnedPost: profile.pinned ? (pinned ? refTo(pinned) : current?.pinnedPost) : undefined,
  };
  return {
    record,
    missingLinks,
    extraLinks,
    newPicture: current?.avatar?.ref?.$link !== cid,
    upToDate: missingLinks.length === 0 && extraLinks.length === 0 && same(record, current),
  };
}

// ------------------------------------------------------------ evening it out

export async function syncBluesky(env: Env): Promise<BlueskyReport> {
  const site = await readSite((path) => readAsset(env, path));
  const account = await readAccount(env);
  const { missing, changed, orphaned } = comparePosts(site.notes, account.posts);

  const report: BlueskyReport = { posted: 0, replaced: 0, deleted: 0, profile: 0, kept: 0, waiting: 0 };
  const replace: typeof changed = [];
  if (changed.length > 0) {
    const shown = await shownPosts(changed.map((c) => c.old.uri)).catch((e) => {
      console.log(`bluesky: ${(e as Error).message}`);
      return new Map<string, Json>();
    });
    for (const c of changed) {
      const post = shown.get(c.old.uri);
      if (!post) report.waiting++; // can't tell whether it has reactions
      else if (hasReactions(post)) report.kept++;
      else replace.push(c);
    }
  }

  const todo = missing.length + replace.length + orphaned.length + ((await compareProfile(site, account)).upToDate ? 0 : 1);
  if (todo === 0) return report;
  if (!env.BLUESKY_APP_PASSWORD) return { ...report, waiting: report.waiting + todo };

  const pds = (method: string, body: Json | ArrayBuffer, headers: Record<string, string> = {}) =>
    call(`${env.BLUESKY_PDS}/xrpc/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body instanceof ArrayBuffer ? body : JSON.stringify(body),
    });
  const { accessJwt } = await pds('com.atproto.server.createSession', {
    identifier: env.BLUESKY_DID,
    password: env.BLUESKY_APP_PASSWORD.trim(),
  });
  const authorization = `Bearer ${accessJwt}`;
  const repo = env.BLUESKY_DID;
  const put = async (collection: string, rkey: string, record: Json): Promise<Stored> => {
    const { uri, cid } = await pds('com.atproto.repo.putRecord', { repo, collection, rkey, record }, { authorization });
    return { uri, cid, value: record };
  };
  const remove = (stored: Stored) => {
    const [collection, rkey] = stored.uri.split('/').slice(-2);
    return pds('com.atproto.repo.deleteRecord', { repo, collection, rkey }, { authorization });
  };
  const attempt = async (what: string, done: 'posted' | 'replaced' | 'deleted' | 'profile', work: () => Promise<void>) => {
    try {
      await work();
      report[done]++;
    } catch (e) {
      // Left for the next run, without holding up the rest.
      report.waiting++;
      console.log(`bluesky: ${what}: ${(e as Error).message}`);
    }
  };
  const publish = async (note: Json) => {
    account.posts.push(await put(POST, await recordKey(note), blueskyPost(note)));
  };
  const unpublish = async (old: Stored) => {
    await remove(old);
    account.posts = account.posts.filter((p) => p !== old);
  };

  for (const note of missing) await attempt(note.url, 'posted', () => publish(note));
  for (const { note, old } of replace) {
    // If only the first half works, the next run finds the post missing.
    await attempt(note.url, 'replaced', async () => {
      await unpublish(old);
      await publish(note);
    });
  }
  for (const old of orphaned) await attempt(old.value[NOTE_URL], 'deleted', () => unpublish(old));

  // Last, since the pin refers to a post.
  const { upToDate, missingLinks, extraLinks, newPicture } = await compareProfile(site, account);
  if (!upToDate) {
    await attempt('profile', 'profile', async () => {
      for (const { key, value } of missingLinks) {
        const stored = await put(LINK, key, value);
        account.links = [...account.links.filter((s) => keyOf(s) !== key), stored];
      }
      if (newPicture) {
        const { path, type, cid } = site.profile.picture;
        const file = await env.ASSETS.fetch(new Request(`https://assets.invalid${path}`));
        if (!file.ok) throw new Error(`${path} not deployed`);
        const { blob } = await pds('com.atproto.repo.uploadBlob', await file.arrayBuffer(), { authorization, 'content-type': type });
        if (blob.ref.$link !== cid) throw new Error(`${path} is ${blob.ref.$link}, not ${cid}`);
      }
      await put(PROFILE, 'self', (await compareProfile(site, account)).record);
      for (const old of extraLinks) await remove(old);
    });
  }
  return report;
}
