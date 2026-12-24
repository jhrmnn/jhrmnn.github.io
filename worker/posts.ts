// Posts by others that are for us, as they arrive in the inbox (inbox.ts).
//
// On the Fediverse there's just one kind of post. A private message, a reply or a
// quote is a post whose fields say so, in any combination:
//
//   to, cc             who may see it: everyone, the author's followers, or only
//                      the people named
//   inReplyTo, quote   which other posts it's about
//   tag                whom it mentions
//
// It's for us if it's addressed to @janh or mentions that account, or if it
// replies to or quotes a note. Those are all kept, in full, and listed on /review (review.ts)
// until archived there. If their author deletes them, they're deleted here too.
// Some also show on the site: see `isComment` in comments.ts.

import type { Message } from './push';
import { AS_PUBLIC, Env, Json, getSelf, idOf, readAsset, sameHost } from './types';

const MAX_HTML = 20_000;
const MAX_TEXT = 5_000;
const MAX_NAME = 100;

export interface Post {
  id: string;
  source: 'fediverse' | 'bluesky';
  author: string;
  name: string;
  handle: string;
  url: string;
  text: string; // empty if it's e.g. just a picture
  audience: 'public' | 'unlisted' | 'followers' | 'direct';
  reply_to: string | null; // the page if it's a note, else the post's id
  quote: string | null; // likewise
  published: number;
  inbox: string | null; // the author's, on the Fediverse: where a Like goes
  raw: string | null; // as it arrived, on the Fediverse
  like_id: string | null;
  liked: number;
}

export type StoredPost = Post & { archived: number; changed_at: number };

// ------------------------------------------------------------------- storing

export function clean(text: string, max = MAX_TEXT): string {
  const t = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return t.length > max ? `${t.slice(0, max).toWellFormed()}…` : t.toWellFormed();
}

export function insertPost(env: Env, p: Post, onConflict = 'DO NOTHING'): D1PreparedStatement {
  const now = Date.now();
  const row = {
    ...p,
    name: clean(p.name, MAX_NAME) || p.handle,
    handle: clean(p.handle, MAX_NAME),
    published: Math.min(p.published || now, now),
    changed_at: now,
  };
  const columns = Object.keys(row);
  return env.DB.prepare(
    `INSERT INTO posts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT (id) ${onConflict}`,
  ).bind(...Object.values(row));
}

// What makes for a new version: one that has to be liked again, and that comes
// back from the archive.
const NEW_VERSION = `DO UPDATE SET
    name = excluded.name, handle = excluded.handle, url = excluded.url, text = excluded.text,
    audience = excluded.audience, reply_to = excluded.reply_to, quote = excluded.quote,
    inbox = excluded.inbox, raw = excluded.raw, liked = 0, archived = 0, changed_at = excluded.changed_at
  WHERE author = excluded.author AND (text <> excluded.text OR audience <> excluded.audience
    OR reply_to IS NOT excluded.reply_to OR quote IS NOT excluded.quote)`;

export async function deletePost(env: Env, id: string, author: string): Promise<void> {
  await env.DB.prepare('DELETE FROM posts WHERE id = ?1 AND author = ?2').bind(id, author).run();
}

// ------------------------------------------------------------------- reading

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decode(html: string): string {
  return html.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{1,8}));/gi, (entity, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? entity;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

// A post's HTML as plain text, with links written out. It needn't be a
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

const asList = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);

const isPublic = (a: unknown) => a === AS_PUBLIC || a === 'as:Public' || a === 'Public';

const mentions = (o: Json, actor: string) =>
  asList(o.tag).some((t) => (t as Json | null)?.type === 'Mention' && (t as Json).href === actor);

// As Mastodon tells them apart.
function audienceOf(o: Json, author: Json): Post['audience'] {
  if (asList(o.to).some(isPublic)) return 'public';
  if (asList(o.cc).some(isPublic)) return 'unlisted';
  return [...asList(o.to), ...asList(o.cc)].includes(author.followers ?? NaN) ? 'followers' : 'direct';
}

// `quote` is from FEP-044f; the others are older.
const quoteOf = (o: Json) => ['quote', '_misskey_quote', 'quoteUrl', 'quoteUri'].map((k) => idOf(o[k])).find(Boolean);

function textOf(o: Json, isQuote: boolean): string {
  // For servers that don't know quotes, the text starts with a link to the other post.
  const html = isQuote ? o.content.replace(/<(p|span)\b[^>]*\bclass="[^"]*\bquote-inline\b[^>]*>.*?<\/\1>/s, '') : o.content;
  // Replies start by mentioning whom they reply to, and messages whom they're for.
  const body = htmlToText(html).replace(/^@janh(@[\w.-]+)?(\s+|$)/i, '');
  const warning = typeof o.summary === 'string' ? htmlToText(o.summary) : '';
  return clean(warning && body ? `[${warning}]\n\n${body}` : body || warning);
}

// The titles of the notes, by their page.
export function titlesOf(feed: Json | null): Map<string, string> {
  return new Map((feed?.items ?? []).map((r: Json) => [r.url, r.title ?? new URL(r.url).pathname.split('/').at(-2)]));
}

// What a post's fields say about it, e.g. "public", "replies to <a note>".
export interface Fact {
  text: string;
  link?: { url: string; label: string };
}

export function factsOf(p: Post, self: string, titles: Map<string, string>): Fact[] {
  const o: Json = p.raw ? JSON.parse(p.raw) : {};
  const named = new Set([...asList(o.to), ...asList(o.cc)]);
  const others = named.size - 1;
  const onlyUs = others > 0 ? `only you and ${others} other${others > 1 ? 's' : ''}` : 'only you';
  const audience = {
    public: 'public',
    unlisted: 'quiet public',
    followers: 'followers only',
    direct: named.has(self) ? onlyUs : 'only people it names',
  }[p.audience];
  const about = (text: string, url: string | null) => (url ? [{ text, link: { url, label: titles.get(url) ?? 'another post' } }] : []);
  return [
    { text: audience },
    ...about('replies to', p.reply_to),
    ...about('quotes', p.quote),
    ...(mentions(o, self) ? [{ text: 'mentions you' }] : []),
  ];
}

export function attachmentsOf(p: Post): { url: string; label: string }[] {
  return asList(p.raw && JSON.parse(p.raw).attachment).flatMap((a) => {
    const { url, name } = (a ?? {}) as Json;
    return typeof url === 'string' && url.startsWith('https://') ? [{ url, label: (typeof name === 'string' && clean(name)) || 'no description' }] : [];
  });
}

// ----------------------------------------------------------------- receiving

// A Create or Update of `object`, sent by `signer` (whose actor document is
// `actor`; the signature is already checked). Returns the news, if there are any.
export async function receivePost(env: Env, object: unknown, signer: string, actor: Json): Promise<Message | undefined> {
  const o = object as Json | null;
  if (!o || typeof o !== 'object' || o.type !== 'Note' || typeof o.content !== 'string') return;
  if (idOf(o.attributedTo) !== signer || !sameHost(o.id, signer)) return;
  if (typeof actor.inbox !== 'string' || !actor.inbox.startsWith('https://')) return;

  const [{ actor: self }, feed, known] = await Promise.all([
    getSelf(env),
    readAsset(env, '/feed.json'),
    env.DB.prepare('SELECT 1 FROM posts WHERE id = ?1').bind(o.id).first(),
  ]);
  const pages = new Map<string, string>((feed?.items ?? []).map((r: Json) => [r._activitypub?.note, r.url]));
  const [parent, quoted] = [idOf(o.inReplyTo), quoteOf(o)];
  const forUs = [...asList(o.to), ...asList(o.cc)].includes(self) || mentions(o, self)
    || [parent, quoted].some((id) => id && pages.has(id));
  if (!forUs && !known) return;

  const user = String(actor.preferredUsername ?? '');
  const post: Post = {
    id: o.id,
    source: 'fediverse',
    author: signer,
    name: String(actor.name ?? '') || user,
    handle: `@${user}@${new URL(signer).host}`,
    url: (asList(o.url).find((u) => sameHost(u, signer)) as string | undefined) ?? o.id,
    text: textOf(o, !!quoted),
    audience: audienceOf(o, actor),
    reply_to: (parent && pages.get(parent)) ?? parent ?? null,
    quote: (quoted && pages.get(quoted)) ?? quoted ?? null,
    published: Date.parse(o.published),
    inbox: actor.inbox,
    raw: JSON.stringify(o),
    like_id: null,
    liked: 0,
  };
  const stored = await insertPost(env, post, NEW_VERSION).run();
  if (stored.meta.changes === 0) {
    // Nothing new to read, but maybe in the rest, e.g. that a quote was approved.
    await env.DB.prepare('UPDATE posts SET raw = ?1 WHERE id = ?2 AND author = ?3').bind(post.raw, post.id, signer).run();
    return;
  }
  // Without saying whose: that's nobody's business in the logs if it's private.
  console.log(`posts: ${known ? 'edited' : 'new'}, ${post.audience}`);
  const facts = factsOf(post, self, titlesOf(feed)).map(({ text, link }) => (link ? `${text} ${link.label}` : text));
  return {
    id: post.id,
    title: `${clean(post.name, MAX_NAME)} (${clean(post.handle, MAX_NAME)})`,
    body: `${known ? 'Edited: ' : ''}${facts.join(' · ')}\n${post.text || '(no text)'}`,
  };
}
