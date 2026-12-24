// Comments on the notes: replies people write on their own Fediverse server or
// on Bluesky. The ones we like there are shown under the note.
//
//   Fediverse   @janh has no app to like them with, so that's done on /review
//               (review.ts), which lists everything that arrives (posts.ts)
//   Bluesky     liked in the app, as @jan.hrmnn.net, and only those are kept. The
//               account's own server (pds/) sends its likes when they change
//               (likesChanged). Whether the replies are still there is checked when
//               a note's comments are read (withdrawn)
//
// Nothing is passed on from one network to the other.
//
// What's stored is plain text, and what's shown is exactly what was liked: after
// an edit, a reply is hidden until confirmed, and a changed name is ignored.

import { type Stored, recordKey, shownPosts } from './bluesky';
import { type Post, clean, insertPost } from './posts';
import { Env, Json, readAsset } from './types';

const NOTES = 'https://hrmnn.net/notes/';

// Whether a post shows on the site once it's liked: only public replies directly
// to a note do. Everything else that people send us, private messages above all,
// is kept in the same table, and this is what keeps it off the site.
export function isComment(p: Pick<Post, 'audience' | 'reply_to' | 'text'>): boolean {
  return (p.audience === 'public' || p.audience === 'unlisted') && !!p.reply_to?.startsWith(NOTES) && p.text !== '';
}

// ------------------------------------------------------------------- Bluesky

const LATEST = 100; // how many likes are looked at for new comments
const CHECK_TIMEOUT_MS = 3000; // while somebody waits for the page

// Accounts can ask not to be shown to people who aren't signed in.
function mayShow(post: Json): boolean {
  return !post.author.labels?.some((l: Json) => l.val === '!no-unauthenticated');
}

// A post's text, with its links written out: Bluesky shortens them in the text
// and keeps the address in a facet, positioned in UTF-8 bytes.
export function blueskyText(record: Json): string {
  const bytes = new TextEncoder().encode(record.text ?? '');
  const text = (from: number, to?: number) => new TextDecoder().decode(bytes.slice(from, to));
  let out = '';
  let at = 0;
  const facets = [...(record.facets ?? [])].sort((a, b) => a.index.byteStart - b.index.byteStart);
  for (const { index, features } of facets) {
    const uri = features.find((f: Json) => f.$type === 'app.bsky.richtext.facet#link')?.uri;
    if (!uri || index.byteStart < at || index.byteEnd > bytes.length) continue;
    const label = text(index.byteStart, index.byteEnd);
    const short = label.replace(/^https?:\/\//, '').replace(/(\.\.\.|…|\/)$/, '');
    out += text(at, index.byteStart) + (uri.replace(/^https?:\/\//, '').startsWith(short) ? uri : `${label} (${uri})`);
    at = index.byteEnd;
  }
  return out + text(at);
}

// The pages of the notes, by the URI of their post.
async function mirroredNotes(env: Env): Promise<Map<string, string>> {
  const feed = await readAsset(env, '/feed.json');
  if (!Array.isArray(feed?.items)) throw new Error('/feed.json not deployed');
  const pages = new Map<string, string>();
  for (const r of feed.items) pages.set(`at://${env.BLUESKY_DID}/app.bsky.feed.post/${await recordKey(r)}`, r.url);
  return pages;
}

// The comment that a liked post makes, if it's a reply to a note that may be shown.
function toComment(post: Json, like: string, pages: Map<string, string>): Post | undefined {
  const note = pages.get(post.record.reply?.parent?.uri);
  const text = clean(blueskyText(post.record));
  if (!note || !text || !mayShow(post)) return undefined;
  return {
    id: post.uri,
    source: 'bluesky',
    author: post.author.did,
    name: post.author.displayName ?? '',
    handle: `@${post.author.handle}`,
    url: `https://bsky.app/profile/${post.author.did}/post/${post.uri.split('/').pop()}`,
    text,
    audience: 'public',
    reply_to: note,
    quote: null,
    published: Date.parse(post.record.createdAt),
    inbox: null,
    raw: null,
    like_id: like,
    liked: 1,
  };
}

async function keptFromBluesky(env: Env): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare("SELECT id, like_id FROM posts WHERE source = 'bluesky'")
    .all<{ id: string; like_id: string }>();
  return new Map(results.map((r) => [r.id, r.like_id]));
}

export interface LikesReport {
  added: number;
  dropped: number;
}

async function apply(env: Env, added: Post[], dropped: string[]): Promise<LikesReport> {
  const statements = [
    ...added.map((p) => insertPost(env, p)),
    ...dropped.map((id) => env.DB.prepare('DELETE FROM posts WHERE id = ?1').bind(id)),
  ];
  if (statements.length > 0) await env.DB.batch(statements);
  return { added: added.length, dropped: dropped.length };
}

// The account's latest likes, newest first, as its server's listRecords returns
// them, but all in one page. There's a cursor if that would be too many.
export interface LikesPage {
  records: Stored[];
  cursor?: string;
}

// The account liked or unliked something: compare its latest likes, which its own
// server sends along, with the comments. (Asking that server for them wouldn't
// work: it's waiting for this, and Cloudflare refuses the call back, with a 523.)
// Bluesky's public API is only asked for the replies themselves, since it learns
// of the like a little later.
export async function likesChanged(env: Env, { records: likes, cursor }: LikesPage): Promise<LikesReport> {
  const [pages, kept] = await Promise.all([mirroredNotes(env), keptFromBluesky(env)]);
  const likeOf = new Map(likes.map((l) => [l.value.subject.uri as string, l.uri]));

  const posts = await shownPosts([...likeOf.keys()].slice(0, LATEST).filter((uri) => !kept.has(uri)));
  const added = [...posts.values()].flatMap((p) => toComment(p, likeOf.get(p.uri)!, pages) ?? []);
  // A like that's older than these may still be there (URIs sort by date).
  const oldest = cursor ? likes.at(-1)!.uri : '';
  const dropped = [...kept].filter(([uri, like]) => !likeOf.has(uri) && like >= oldest).map(([uri]) => uri);
  return apply(env, added, dropped);
}

// Which of these comments their author has deleted, or no longer wants shown to
// everyone. Bluesky doesn't tell us, so it's asked when somebody reads them, at most
// once a minute. If it doesn't answer soon, they stay as they are.
async function withdrawn(comments: Post[]): Promise<string[]> {
  const ids = comments.filter((c) => c.source === 'bluesky').map((c) => c.id);
  try {
    const there = await shownPosts(ids, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS), cf: { cacheTtl: 60, cacheEverything: true } });
    return ids.filter((id) => !there.has(id) || !mayShow(there.get(id)!));
  } catch (e) {
    console.log(`comments: ${(e as Error).message}`);
    return [];
  }
}

// ------------------------------------------------------------------- showing

// GET /janh/comments/<slug>: the replies to show on a note's page, oldest first,
// for the script there (templates/post.html.in).
export async function comments(env: Env, slug: string): Promise<Response> {
  const { results } = await env.DB.prepare('SELECT * FROM posts WHERE reply_to = ?1 AND liked = 1 ORDER BY published')
    .bind(`${NOTES}${slug}/`).all<Post>();
  const gone = await withdrawn(results);
  if (gone.length > 0) await apply(env, [], gone);
  const shown = results.filter((c) => isComment(c) && !gone.includes(c.id)).map(({ source, name, handle, url, text, published }) => (
    { source, name, handle, url, text, published: new Date(published).toISOString() }
  ));
  return Response.json(
    { comments: shown },
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' } },
  );
}
