// Mirror the notes to the Bluesky account @jan.hrmnn.net, through its own server
// (pds/). Each run compares the deployed post records with the posts that are
// there, and evens them out:
//
//   a note without a post                -> post it, dated like the note: in full
//                                           if it fits, otherwise an excerpt with
//                                           a link card
//   a post whose note isn't deployed     -> delete it
//
// Nothing is remembered in between. A post made here names its note in NOTE_URL,
// which also keeps posts written in the app out of this. So deleting a post makes
// the next run post the note again, as it reads by then; that's the way to carry
// over an edit, which isn't done automatically since it costs the post's likes
// and replies.

import { sha256 } from './keys';
import { Env, Json, USER_AGENT, readAsset } from './types';

const COLLECTION = 'app.bsky.feed.post';
// An extra field in the post's record, which Bluesky ignores.
const NOTE_URL = 'hrmnnNoteUrl';
const MAX_GRAPHEMES = 300;
const TIMEOUT_MS = 15_000;

export interface BlueskyReport {
  posted: number;
  deleted: number;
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
  const ends = [...text.matchAll(SENTENCE_END)].map((m) => m.index + m[0].length).filter((end) => end <= length);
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
    $type: COLLECTION,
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

// The post's key, a timestamp id (https://atproto.com/specs/tid). Derived from
// the note alone, so overlapping runs write the same post rather than two.
export async function recordKey(record: Json): Promise<string> {
  const hash = new DataView((await sha256(record.id)).buffer);
  const micros = BigInt(Date.parse(record.date_published)) * 1000n + BigInt(hash.getUint32(0) % 1000);
  let bits = (micros << 10n) | BigInt(hash.getUint32(4) % 1024);
  let key = '';
  for (let i = 0; i < 13; i++, bits >>= 5n) key = '234567abcdefghijklmnopqrstuvwxyz'[Number(bits & 31n)] + key;
  return key;
}

async function call(env: Env, method: string, init: RequestInit = {}): Promise<Json> {
  const res = await fetch(`${env.BLUESKY_PDS}/xrpc/${method}`, {
    ...init,
    headers: { 'user-agent': USER_AGENT, ...init.headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${method.split('?')[0]}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function post(env: Env, method: string, body: Json, token?: string): Promise<Json> {
  return call(env, method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

// The posts made here, as [note URL, post key].
async function mirrored(env: Env): Promise<[string, string][]> {
  const found: [string, string][] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ repo: env.BLUESKY_DID, collection: COLLECTION, limit: '100', ...(cursor ? { cursor } : {}) });
    const page = await call(env, `com.atproto.repo.listRecords?${query}`);
    for (const { uri, value } of page.records) {
      if (value[NOTE_URL]) found.push([value[NOTE_URL], uri.split('/').pop()]);
    }
    cursor = page.cursor;
  } while (cursor);
  return found;
}

export async function syncBluesky(env: Env): Promise<BlueskyReport> {
  const feed = await readAsset(env, '/feed.json');
  if (!Array.isArray(feed?.items)) throw new Error('/feed.json not deployed');
  const records: Json[] = feed.items;

  const posts = await mirrored(env);
  const there = new Set(posts.map(([url]) => url));
  const deployed = new Set(records.map((r) => r.url));
  const missing = records.filter((r) => !there.has(r.url)).reverse(); // oldest first
  const orphaned = posts.filter(([url]) => !deployed.has(url));

  const report: BlueskyReport = { posted: 0, deleted: 0, waiting: missing.length + orphaned.length };
  if (report.waiting === 0 || !env.BLUESKY_APP_PASSWORD) return report;

  const { accessJwt } = await post(env, 'com.atproto.server.createSession', {
    identifier: env.BLUESKY_DID,
    password: env.BLUESKY_APP_PASSWORD.trim(),
  });
  const write = async (method: string, url: string, body: Json, done: 'posted' | 'deleted') => {
    try {
      await post(env, method, { repo: env.BLUESKY_DID, collection: COLLECTION, ...body }, accessJwt);
      report[done]++;
      report.waiting--;
    } catch (e) {
      // Left for the next run, without holding up the rest.
      console.log(`bluesky: ${url}: ${(e as Error).message}`);
    }
  };
  for (const r of missing) {
    await write('com.atproto.repo.putRecord', r.url, { rkey: await recordKey(r), record: blueskyPost(r) }, 'posted');
  }
  for (const [url, rkey] of orphaned) {
    await write('com.atproto.repo.deleteRecord', url, { rkey }, 'deleted');
  }
  return report;
}
