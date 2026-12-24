// Comments on the notes: replies people write on their own Fediverse server or
// on Bluesky. The ones we like there are shown under the note.
//
//   Fediverse   replies arrive in the inbox (inbox.ts) and are kept. @janh has no
//               app to like them with, so that's done on /review (review.ts)
//   Bluesky     liked in the app, as @jan.hrmnn.net, and only those are kept. The
//               account's own server (pds/) sends its likes when they change
//               (likesChanged). An hourly look at the threads (collectBluesky)
//               finds deleted replies, and whatever was missed
//
// Only public, direct replies to a note count; replies to replies are ignored.
// Nothing is passed on from one network to the other.
//
// What's stored is plain text, and what's shown is exactly what was liked: after
// an edit, a reply is hidden until confirmed, and a changed name is ignored.

import { type Stored, appview, recordKey, shownPosts } from './bluesky';
import type { Message } from './push';
import { AS_PUBLIC, Env, Json, idOf, readAsset, sameHost } from './types';

const MAX_HTML = 20_000;
const MAX_TEXT = 5_000;
const MAX_NAME = 100;

export interface Comment {
  id: string;
  source: 'fediverse' | 'bluesky';
  note: string; // the URL of the note's page
  author: string;
  name: string;
  handle: string;
  url: string;
  text: string;
  published: number;
  inbox?: string; // the author's, on the Fediverse: where a Like goes
  like?: string; // our like of it, on Bluesky
}

// ------------------------------------------------------------------- storing

function clean(text: string, max: number): string {
  const t = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return t.length > max ? `${t.slice(0, max).toWellFormed()}…` : t.toWellFormed();
}

const COLUMNS = 'id, source, note, author, name, handle, url, text, published, inbox, like_id, shown, changed_at';

function values(c: Comment, now: number): (string | number | null)[] {
  return [
    c.id, c.source, c.note, c.author, clean(c.name, MAX_NAME) || c.handle, clean(c.handle, MAX_NAME),
    c.url, c.text, Math.min(c.published || now, now), c.inbox ?? null, c.like ?? null, c.source === 'bluesky' ? 1 : 0, now,
  ];
}

export async function deleteComment(env: Env, id: string, author: string): Promise<void> {
  await env.DB.prepare('DELETE FROM comments WHERE id = ?1 AND author = ?2').bind(id, author).run();
}

// ----------------------------------------------------------------- Fediverse

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decode(html: string): string {
  return html.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{1,8}));/gi, (entity, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? entity;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

// A reply's HTML as plain text, with links written out. It needn't be a
// sanitizer: the result is only ever shown as text.
export function htmlToText(html: string): string {
  const bare = (url: string) => url.replace(/^https?:\/\//, '').replace(/[/…]+$/, '');
  return decode(
    html
      .slice(0, MAX_HTML)
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/<a\b([^>]*)>(.*?)<\/a>/gi, (_, attrs: string, inner: string) => {
        const href = attrs.match(/\bhref="(https?:[^"]*)"/i)?.[1];
        const label = inner.replace(/<[^>]*>/g, '').trim();
        if (!href || /^[@#]/.test(label)) return label; // mentions and hashtags stay as they are
        return bare(href).startsWith(bare(label)) ? href : `${label} (${href})`;
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<\/?(p|div|blockquote|ul|ol|pre|h[1-6])\b[^>]*>/gi, '\n\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const asList = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined ? [] : [x]);

function isPublic(note: Json): boolean {
  return [...asList(note.to), ...asList(note.cc)].some((a) => a === AS_PUBLIC || a === 'as:Public' || a === 'Public');
}

// A Create or Update of `object`, sent by `signer` (whose actor document is
// `actor`; the signature is already checked). Returns the news, if there are any.
export async function receiveReply(env: Env, object: unknown, signer: string, actor: Json): Promise<Message | undefined> {
  const reply = object as Json | null;
  if (!reply || typeof reply !== 'object' || reply.type !== 'Note' || typeof reply.content !== 'string') return;
  if (idOf(reply.attributedTo) !== signer || !sameHost(reply.id, signer)) return;
  // One that's no longer public is as good as deleted.
  if (!isPublic(reply)) {
    await deleteComment(env, reply.id, signer);
    return;
  }

  const target = idOf(reply.inReplyTo);
  const feed = await readAsset(env, '/feed.json');
  const note = target && feed?.items?.find((r: Json) => r._activitypub?.note === target);
  if (!note || typeof actor.inbox !== 'string' || !actor.inbox.startsWith('https://')) return;

  const user = String(actor.preferredUsername ?? '');
  const warning = typeof reply.summary === 'string' ? htmlToText(reply.summary) : '';
  // Replies start by mentioning whom they reply to, which here is always us.
  const body = htmlToText(reply.content).replace(/^@janh(@[\w.-]+)?(\s+|$)/i, '');
  if (!body) return; // e.g. just a picture
  const url = asList(reply.url).find((u) => sameHost(u, signer)) as string | undefined;
  const comment: Comment = {
    id: reply.id,
    source: 'fediverse',
    note: note.url,
    author: signer,
    name: String(actor.name ?? '') || user,
    handle: `@${user}@${new URL(signer).host}`,
    url: url ?? reply.id,
    text: clean(warning ? `[${warning}]\n\n${body}` : body, MAX_TEXT),
    published: Date.parse(reply.published),
    inbox: actor.inbox,
  };
  const known = await env.DB.prepare('SELECT 1 FROM comments WHERE id = ?1').bind(reply.id).first();
  const stored = await env.DB.prepare(
    `INSERT INTO comments (${COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
     ON CONFLICT (id) DO UPDATE SET
       name = ?5, handle = ?6, url = ?7, text = ?8, inbox = ?10, shown = 0, changed_at = ?13
     WHERE author = ?4 AND text <> ?8`,
  ).bind(...values(comment, Date.now())).run();
  if (stored.meta.changes === 0) return; // nothing new in it
  console.log(`comments: ${reply.id} on ${note.url}`);
  const who = `${clean(comment.name, MAX_NAME)} (${clean(comment.handle, MAX_NAME)})`;
  return { id: reply.id, title: known ? `${who} edited a reply` : who, body: comment.text };
}

// ------------------------------------------------------------------- Bluesky

const MAX_THREADS = 40; // per run, under Workers Free's 50 outbound requests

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
function toComment(post: Json, like: string, pages: Map<string, string>): Comment | undefined {
  const note = pages.get(post.record.reply?.parent?.uri);
  const text = clean(blueskyText(post.record), MAX_TEXT);
  if (!note || !text || !mayShow(post)) return undefined;
  return {
    id: post.uri,
    source: 'bluesky',
    note,
    author: post.author.did,
    name: post.author.displayName ?? '',
    handle: `@${post.author.handle}`,
    url: `https://bsky.app/profile/${post.author.did}/post/${post.uri.split('/').pop()}`,
    text,
    published: Date.parse(post.record.createdAt),
    like,
  };
}

async function keptFromBluesky(env: Env): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare("SELECT id, like_id FROM comments WHERE source = 'bluesky'")
    .all<{ id: string; like_id: string }>();
  return new Map(results.map((r) => [r.id, r.like_id]));
}

export interface LikesReport {
  added: number;
  dropped: number;
}

async function apply(env: Env, added: Comment[], dropped: string[]): Promise<LikesReport> {
  const now = Date.now();
  const statements = [
    ...added.map((c) => {
      const row = values(c, now);
      return env.DB.prepare(`INSERT OR IGNORE INTO comments (${COLUMNS}) VALUES (${row.map(() => '?').join(', ')})`).bind(...row);
    }),
    ...dropped.map((id) => env.DB.prepare('DELETE FROM comments WHERE id = ?1').bind(id)),
  ];
  if (statements.length > 0) await env.DB.batch(statements);
  return { added: added.length, dropped: dropped.length };
}

// The account's latest likes, newest first, as its server's listRecords returns
// them. There's a cursor if there are older ones.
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

  const posts = await shownPosts([...likeOf.keys()].filter((uri) => !kept.has(uri)));
  const added = [...posts.values()].flatMap((p) => toComment(p, likeOf.get(p.uri)!, pages) ?? []);
  // A like that's older than these may still be there (URIs sort by date), which
  // the hourly run finds out.
  const oldest = cursor ? likes.at(-1)!.uri : '';
  const dropped = [...kept].filter(([uri, like]) => !likeOf.has(uri) && like >= oldest).map(([uri]) => uri);
  return apply(env, added, dropped);
}

// Go through the replies to all notes: keep those we like, and drop those that
// were deleted or that we no longer like. The account wrote the post at the root
// of the thread, so Bluesky marks what it liked with `rootAuthorLike`.
export async function collectBluesky(env: Env): Promise<LikesReport> {
  const [pages, kept] = await Promise.all([mirroredNotes(env), keptFromBluesky(env)]);
  const inThread = new Map<string, Comment | undefined>(); // by URI, if to be shown

  const replied = [...(await shownPosts([...pages.keys()])).values()].filter((p) => p.replyCount > 0);
  if (replied.length > MAX_THREADS) console.log(`comments: only checking ${MAX_THREADS} of ${replied.length} threads`);
  for (const { uri } of replied.slice(0, MAX_THREADS)) {
    const { thread } = await appview('app.bsky.feed.getPostThread', { uri, depth: '1', parentHeight: '0' });
    for (const { post, threadContext } of thread.replies ?? []) {
      // Blocked and deleted replies come without a post.
      if (!post) continue;
      const like = threadContext?.rootAuthorLike;
      inThread.set(post.uri, like && toComment(post, like, pages));
    }
  }

  // A thread can leave out a reply for other reasons, so ask for it by name
  // before taking it as deleted.
  const there = await shownPosts([...kept.keys()].filter((id) => !inThread.has(id)));
  const stays = (id: string) => {
    const post = there.get(id);
    return inThread.has(id) ? !!inThread.get(id) : !!post && mayShow(post);
  };
  return apply(
    env,
    [...inThread.values()].filter((c) => c !== undefined).filter((c) => !kept.has(c.id)),
    [...kept.keys()].filter((id) => !stays(id)),
  );
}

// ------------------------------------------------------------------- showing

// GET /janh/comments/<slug>: the replies to show on a note's page, oldest first,
// for the script there (templates/post.html.in).
export async function comments(env: Env, slug: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT source, name, handle, url, text, published FROM comments
     WHERE note = ?1 AND shown = 1 ORDER BY published`,
  ).bind(`https://hrmnn.net/notes/${slug}/`).all<Json>();
  return Response.json(
    { comments: results.map((c) => ({ ...c, published: new Date(c.published).toISOString() })) },
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' } },
  );
}
