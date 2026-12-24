// What arrives for @janh on the Fediverse. Liking a reply also shows it on the site
// (comments.ts); replies on Bluesky are liked in its app instead. Messages
// (messages.ts) can only be read here, and removed.
//
//   GET  /review                  the messages and replies, with buttons (behind Access)
//   POST /review                  like or unlike a reply, or remove a message
//   ...  /review/push             turn notifications on or off (push.ts)
//
// The page can be added to a phone's Home Screen, where it's an app that gets
// notifications. What runs in the browser for that is in review-app/, which the
// build puts next to the other static files.

import { allowedByAccess } from './access';
import type { Comment } from './comments';
import { deliverDue, queue } from './delivery';
import type { Post } from './messages';
import { changeSubscription, pushKey } from './push';
import { AS_CONTEXT, Env, Json, getSelf, readAsset } from './types';

type Row = Comment & { inbox: string; like_id: string | null; shown: number; changed_at: number };
type MessageRow = Post & { private: number; note: string | null; changed_at: number };

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
const slugOf = (note: string) => new URL(note).pathname.split('/').at(-2);

// One of either, with the buttons for it.
function article(p: Row | MessageRow, titles: Map<string, string>, buttons: string): string {
  const on = p.note ? `\n· on <a href="${esc(p.note)}">${esc(titles.get(p.note) ?? slugOf(p.note))}</a>` : '';
  const kind = 'private' in p ? ` · ${p.private ? 'private' : 'public'}` : '';
  return `<article>
<p><strong>${esc(p.name)}</strong> ${esc(p.handle)} · <a href="${esc(p.url)}" rel="noreferrer">${new Date(p.published).toISOString().slice(0, 10)}</a>${kind}${on}</p>
<blockquote>${esc(p.text)}</blockquote>
<form method="post"><input type="hidden" name="id" value="${esc(p.id)}"><input type="hidden" name="version" value="${p.changed_at}">
${buttons}</form>
</article>`;
}

function replyHtml(c: Row, titles: Map<string, string>): string {
  const button = (like: number, label: string) => `<button name="like" value="${like}">${label}</button>`;
  const actions = c.shown
    ? `${button(0, 'Unlike')} ♥ Liked, and shown on the site`
    : c.like_id
      ? `${button(1, 'Show again')} ${button(0, 'Unlike')} ♥ Edited since you liked it, so not shown`
      : button(1, '♥ Like');
  return article(c, titles, actions);
}

async function reviewPage(env: Env): Promise<Response> {
  const [replies, messages, feed, key] = await Promise.all([
    env.DB.prepare("SELECT * FROM comments WHERE source = 'fediverse' ORDER BY changed_at DESC LIMIT 200").all<Row>(),
    env.DB.prepare('SELECT * FROM messages ORDER BY changed_at DESC LIMIT 200').all<MessageRow>(),
    readAsset(env, '/feed.json'),
    pushKey(env),
  ]);
  const titles = new Map<string, string>(
    (feed?.items ?? []).flatMap((r: Json) => (r.title ? [[r.url, r.title]] : [])),
  );
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fediverse · hrmnn.net</title>
<link rel="manifest" href="/review.webmanifest">
<link rel="apple-touch-icon" href="/janh/profile-pic-web.png">
<script type="module" src="/review.js"></script>
<style>
:root { color-scheme: light dark }
body { font-family: sans-serif; line-height: 1.5; max-width: 37.5em; margin: 0 auto; padding: 0 5px 30px; overflow-wrap: anywhere }
article { margin-bottom: 2em }
article p { margin: 0 }
blockquote { white-space: pre-wrap; margin: .5em 0; padding-left: 1em; border-left: 2px solid #999 }
button { font: inherit; padding: .3em 1em }
</style>
<h1>@janh on the Fediverse</h1>
<p id="push" data-key="${key}"><button hidden></button> <span>To get notifications on an iPhone, add this page to the Home Screen and open it from there.</span></p>
${messages.results.length > 0 ? `<h2>Messages</h2>
<p>Private messages and mentions. They’re never shown on the site, and can’t be answered from here.</p>
${messages.results.map((m) => article(m, titles, '<button name="remove" value="1">Remove</button>')).join('\n')}` : ''}
<h2>Replies to notes</h2>
<p>Liking one also shows it under the note. Like replies on Bluesky in its app.</p>
${replies.results.map((c) => replyHtml(c, titles)).join('\n') || '<p>None yet.</p>'}
`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; connect-src 'self'; manifest-src 'self'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'referrer-policy': 'same-origin',
    },
  });
}

// Show a reply and send its author a Like, unless they have one already.
async function like(env: Env, c: Row, now: number): Promise<D1PreparedStatement[]> {
  const { actor } = await getSelf(env);
  const id = c.like_id ?? `${actor}#likes/${crypto.randomUUID()}`;
  const activity = { '@context': AS_CONTEXT, id, type: 'Like', actor, to: [c.author], object: c.id };
  return [
    env.DB.prepare('UPDATE comments SET shown = 1, like_id = ?1 WHERE id = ?2').bind(id, c.id),
    ...(c.like_id ? [] : queue(env, [activity], [{ activity: id, inbox: c.inbox }], now)),
  ];
}

// Hide a reply and take the Like back.
async function unlike(env: Env, c: Row, now: number): Promise<D1PreparedStatement[]> {
  if (!c.like_id) return [];
  const { actor } = await getSelf(env);
  const id = `${c.like_id}/undo`;
  const activity = {
    '@context': AS_CONTEXT,
    id,
    type: 'Undo',
    actor,
    to: [c.author],
    object: { id: c.like_id, type: 'Like', actor, object: c.id },
  };
  return [
    env.DB.prepare('UPDATE comments SET shown = 0, like_id = NULL WHERE id = ?1').bind(c.id),
    // If the Like is still waiting to be retried, it mustn't arrive after this.
    env.DB.prepare('DELETE FROM deliveries WHERE activity = ?1').bind(c.like_id),
    ...queue(env, [activity], [{ activity: id, inbox: c.inbox }], now),
  ];
}

export async function review(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!(await allowedByAccess(request, env))) return new Response('Forbidden', { status: 403 });
  const { origin, pathname } = new URL(request.url);
  if (request.method === 'GET' || request.method === 'HEAD') return reviewPage(env);

  // The sign-in is a cookie, so make sure it's our own page that's asking.
  if (request.headers.get('origin') !== origin) return new Response('Forbidden', { status: 403 });
  if (pathname === '/review/push') return changeSubscription(request, env);
  const form = await request.formData();
  const back = new Response(null, { status: 303, headers: { location: `${origin}/review` } });
  // Only the version that was on the page: if the post was edited since,
  // nothing happens and the page comes back with the new text.
  const version = [String(form.get('id')), Number(form.get('version'))];
  if (form.get('remove') === '1') {
    await env.DB.prepare('DELETE FROM messages WHERE id = ?1 AND changed_at = ?2').bind(...version).run();
    return back;
  }
  const wanted = String(form.get('like'));
  if (wanted !== '0' && wanted !== '1') return new Response('Bad Request', { status: 400 });
  const c = await env.DB.prepare("SELECT * FROM comments WHERE id = ?1 AND changed_at = ?2 AND source = 'fediverse'")
    .bind(...version).first<Row>();
  const statements = c ? await (wanted === '1' ? like : unlike)(env, c, Date.now()) : [];
  if (statements.length > 0) {
    await env.DB.batch(statements);
    ctx.waitUntil(deliverDue(env));
  }
  return back;
}
