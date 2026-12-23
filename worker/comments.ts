// Comments on the notes: replies people write on their own Fediverse server or
// on Bluesky, shown under the note once approved (review.ts).
//
//   Fediverse   replies arrive in the inbox (inbox.ts)
//   Bluesky     its public API is asked every hour (collectBluesky)
//
// Only public, direct replies to a note count; replies to replies are ignored.
// Nothing is passed on from one network to the other.
//
// What's stored is plain text, and what's shown is exactly what was approved: a
// changed text goes back to pending, and a changed name alone is ignored.

import { recordKey } from './bluesky';
import { AS_PUBLIC, Env, Json, USER_AGENT, getSelf, idOf, readAsset } from './types';

const MAX_HTML = 20_000;
const MAX_TEXT = 5_000;
const MAX_NAME = 100;

export interface Comment {
  id: string;
  source: 'fediverse' | 'bluesky';
  note: string;
  author: string;
  name: string;
  handle: string;
  url: string;
  text: string;
  published: number;
}

// ------------------------------------------------------------------- storing

function clean(text: string, max: number): string {
  const t = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return t.length > max ? `${t.slice(0, max).toWellFormed()}…` : t.toWellFormed();
}

// Store a comment, or its new text. An approved comment whose text changed has
// to be approved again; a rejected one stays rejected.
function save(env: Env, c: Comment, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO comments (id, source, note, author, name, handle, url, text, published, changed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (id) DO UPDATE SET
       name = ?5, handle = ?6, url = ?7, text = ?8, changed_at = ?10,
       status = CASE status WHEN 'approved' THEN 'pending' ELSE status END
     WHERE author = ?4 AND text <> ?8`,
  ).bind(
    c.id, c.source, c.note, c.author, clean(c.name, MAX_NAME) || c.handle, clean(c.handle, MAX_NAME),
    c.url, c.text, Math.min(c.published || now, now), now,
  );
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

// Is this an https URL, and on the same host as `of`?
function sameHost(url: unknown, of: string): url is string {
  try {
    const u = new URL(url as string);
    return u.protocol === 'https:' && u.host === new URL(of).host;
  } catch {
    return false;
  }
}

// A Create or Update of `object`, sent by `signer` (whose actor document is
// `actor`; the signature is already checked).
export async function receiveReply(env: Env, object: unknown, signer: string, actor: Json): Promise<void> {
  const reply = object as Json | null;
  if (!reply || typeof reply !== 'object' || reply.type !== 'Note' || typeof reply.content !== 'string') return;
  if (idOf(reply.attributedTo) !== signer || !sameHost(reply.id, signer)) return;
  // One that's no longer public is as good as deleted.
  if (!isPublic(reply)) return deleteComment(env, reply.id, signer);

  const target = idOf(reply.inReplyTo);
  const feed = await readAsset(env, '/feed.json');
  if (!target || !feed?.items?.some((r: Json) => r._activitypub?.note === target)) return;

  const user = String(actor.preferredUsername ?? '');
  const warning = typeof reply.summary === 'string' ? htmlToText(reply.summary) : '';
  // Replies start by mentioning whom they reply to, which here is always us.
  const body = htmlToText(reply.content).replace(/^@janh(@[\w.-]+)?(\s+|$)/i, '');
  if (!body) return; // e.g. just a picture
  const url = asList(reply.url).find((u) => sameHost(u, signer)) as string | undefined;
  await save(env, {
    id: reply.id,
    source: 'fediverse',
    note: target,
    author: signer,
    name: String(actor.name ?? '') || user,
    handle: `@${user}@${new URL(signer).host}`,
    url: url ?? reply.id,
    text: clean(warning ? `[${warning}]\n\n${body}` : body, MAX_TEXT),
    published: Date.parse(reply.published),
  }, Date.now()).run();
  console.log(`comments: ${reply.id} on ${target}`);
}

// ------------------------------------------------------------------- Bluesky

const APPVIEW = 'https://public.api.bsky.app';
const MAX_URIS = 25; // per getPosts
const MAX_THREADS = 40; // per run, under Workers Free's 50 outbound requests
const TIMEOUT_MS = 15_000;

async function appview(method: string, params: [string, string][]): Promise<Json> {
  const res = await fetch(`${APPVIEW}/xrpc/${method}?${new URLSearchParams(params)}`, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${method}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function getPosts(uris: string[]): Promise<Json[]> {
  const found: Json[] = [];
  for (let i = 0; i < uris.length; i += MAX_URIS) {
    const batch = uris.slice(i, i + MAX_URIS).map((u): [string, string] => ['uris', u]);
    found.push(...(await appview('app.bsky.feed.getPosts', batch)).posts);
  }
  return found;
}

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

// Fetch the replies to the mirrored posts, and forget the ones deleted there.
export async function collectBluesky(env: Env): Promise<{ replies: number; deleted: number }> {
  const feed = await readAsset(env, '/feed.json');
  if (!Array.isArray(feed?.items)) throw new Error('/feed.json not deployed');
  const noteOf = new Map<string, string>();
  for (const r of feed.items) {
    noteOf.set(`at://${env.BLUESKY_DID}/app.bsky.feed.post/${await recordKey(r)}`, r._activitypub.note);
  }

  const now = Date.now();
  const seen = new Set<string>();
  const statements: D1PreparedStatement[] = [];
  const replied = (await getPosts([...noteOf.keys()])).filter((p) => p.replyCount > 0);
  if (replied.length > MAX_THREADS) console.log(`comments: only checking ${MAX_THREADS} of ${replied.length} threads`);
  for (const { uri } of replied.slice(0, MAX_THREADS)) {
    const { thread } = await appview('app.bsky.feed.getPostThread', [['uri', uri], ['depth', '1'], ['parentHeight', '0']]);
    for (const { post } of thread.replies ?? []) {
      // Blocked and deleted replies come without a post.
      if (!post || !mayShow(post) || post.record.reply?.parent?.uri !== uri) continue;
      const text = clean(blueskyText(post.record), MAX_TEXT);
      if (!text) continue;
      seen.add(post.uri);
      statements.push(save(env, {
        id: post.uri,
        source: 'bluesky',
        note: noteOf.get(uri)!,
        author: post.author.did,
        name: post.author.displayName ?? '',
        handle: `@${post.author.handle}`,
        url: `https://bsky.app/profile/${post.author.did}/post/${post.uri.split('/').pop()}`,
        text,
        published: Date.parse(post.record.createdAt),
      }, now));
    }
  }

  // A thread can leave out a reply for other reasons, so ask for it by name
  // before taking it as deleted.
  const { results } = await env.DB.prepare("SELECT id FROM comments WHERE source = 'bluesky'").all<{ id: string }>();
  const missing = results.map((r) => r.id).filter((id) => !seen.has(id));
  const there = new Set((await getPosts(missing)).filter(mayShow).map((p) => p.uri));
  const deleted = missing.filter((id) => !there.has(id));
  statements.push(...deleted.map((id) => env.DB.prepare('DELETE FROM comments WHERE id = ?1').bind(id)));

  if (statements.length > 0) await env.DB.batch(statements);
  return { replies: seen.size, deleted: deleted.length };
}

// ------------------------------------------------------------------- showing

// GET /janh/comments/<slug>: a note's approved comments, oldest first, for the
// script on its page (templates/post.html.in).
export async function comments(env: Env, slug: string): Promise<Response> {
  const self = await getSelf(env);
  const { results } = await env.DB.prepare(
    `SELECT source, name, handle, url, text, published FROM comments
     WHERE note = ?1 AND status = 'approved' ORDER BY published`,
  ).bind(new URL(`notes/${slug}`, self.actor).href).all<Json>();
  return Response.json(
    { comments: results.map((c) => ({ ...c, published: new Date(c.published).toISOString() })) },
    { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' } },
  );
}
