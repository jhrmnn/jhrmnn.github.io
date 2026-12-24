// Posts from the Fediverse that arrive in the inbox. A public reply to a note is
// a comment (comments.ts). Anything else that's for us is a message: private ones,
// followers-only replies to a note, and public posts that mention us. Those are
// only listed on /review (review.ts), until removed there or by their author.

import { MAX_NAME, MAX_TEXT, clean, deleteComment, htmlToText, receiveReply } from './comments';
import type { Message } from './push';
import { AS_PUBLIC, Env, Json, getSelf, idOf, readAsset, sameHost } from './types';

export interface Post {
  id: string;
  author: string;
  name: string;
  handle: string;
  url: string;
  text: string; // empty if it's e.g. just a picture
  published: number;
}

const asList = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined ? [] : [x]);

const isPublic = (audience: unknown[]) => audience.some((a) => a === AS_PUBLIC || a === 'as:Public' || a === 'Public');

function readPost(object: Json, author: string, actor: Json): Post {
  const user = String(actor.preferredUsername ?? '');
  const handle = clean(`@${user}@${new URL(author).host}`, MAX_NAME);
  const warning = typeof object.summary === 'string' ? htmlToText(object.summary) : '';
  // Replies start by mentioning whom they reply to, and messages whom they're for.
  const body = htmlToText(object.content).replace(/^@janh(@[\w.-]+)?(\s+|$)/i, '');
  const now = Date.now();
  return {
    id: object.id,
    author,
    name: clean(String(actor.name ?? ''), MAX_NAME) || clean(user, MAX_NAME) || handle,
    handle,
    url: (asList(object.url).find((u) => sameHost(u, author)) as string | undefined) ?? object.id,
    text: body && clean(warning ? `[${warning}]\n\n${body}` : body, MAX_TEXT),
    published: Math.min(Date.parse(object.published) || now, now),
  };
}

export async function deleteMessage(env: Env, id: string, author: string): Promise<void> {
  await env.DB.prepare('DELETE FROM messages WHERE id = ?1 AND author = ?2').bind(id, author).run();
}

// A Create or Update of `object`, sent by `signer` (whose actor document is
// `actor`; the signature is already checked). Returns the news, if there are any.
export async function receivePost(env: Env, object: unknown, signer: string, actor: Json): Promise<Message | undefined> {
  const o = object as Json | null;
  if (!o || typeof o !== 'object' || o.type !== 'Note' || typeof o.content !== 'string') return;
  if (idOf(o.attributedTo) !== signer || !sameHost(o.id, signer)) return;
  const post = readPost(o, signer, actor);
  const audience = [...asList(o.to), ...asList(o.cc)];

  const target = idOf(o.inReplyTo);
  const feed = await readAsset(env, '/feed.json');
  const note: string | undefined = target && feed?.items?.find((r: Json) => r._activitypub?.note === target)?.url;
  if (isPublic(audience)) {
    if (note) {
      await deleteMessage(env, post.id, signer); // if it was private before
      return receiveReply(env, post, note, actor.inbox);
    }
  } else {
    await deleteComment(env, post.id, signer); // if it was public before
  }

  const { actor: self } = await getSelf(env);
  const mentioned = asList(o.tag).some((t) => (t as Json | null)?.type === 'Mention' && (t as Json).href === self);
  if (!note && !mentioned && !audience.includes(self)) {
    await deleteMessage(env, post.id, signer); // if it was for us before
    return;
  }
  return receiveMessage(env, post, o, !isPublic(audience), note);
}

async function receiveMessage(env: Env, post: Post, object: Json, isPrivate: boolean, note?: string): Promise<Message | undefined> {
  // Listed by address, since the original often can't be opened.
  const files = asList(object.attachment).map((a) => (a as Json | null)?.url).filter((u) => /^https:\/\//.test(String(u)));
  const text = clean([post.text, ...files.map((u) => `[attachment: ${u}]`)].filter(Boolean).join('\n\n'), MAX_TEXT) || '(no text)';
  const known = await env.DB.prepare('SELECT 1 FROM messages WHERE id = ?1').bind(post.id).first();
  const stored = await env.DB.prepare(
    `INSERT INTO messages (id, author, name, handle, url, text, private, note, published, changed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (id) DO UPDATE SET
       name = ?3, handle = ?4, url = ?5, text = ?6, private = ?7, note = ?8, changed_at = ?10
     WHERE author = ?2 AND (text <> ?6 OR private <> ?7)`,
  ).bind(post.id, post.author, post.name, post.handle, post.url, text, isPrivate ? 1 : 0, note ?? null, post.published, Date.now()).run();
  if (stored.meta.changes === 0) return; // nothing new in it
  // Without saying whose: it's nobody's business in the logs.
  console.log(`messages: a ${isPrivate ? 'private' : 'public'} one`);
  const what = isPrivate ? 'a private message' : 'a mention';
  return { id: post.id, title: `${post.name} (${post.handle}): ${known ? `edited ${what}` : what}`, body: text };
}
