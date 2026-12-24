// Liking replies from the Fediverse as @janh, which also shows them on the site
// (comments.ts). Replies on Bluesky are liked in its app instead.
//
//   GET  /review                  the replies, with buttons (behind Access)
//   POST /review                  like or unlike one
//   ...  /review/push             turn notifications on or off (push.ts)
//   GET  /replies/<token>.xml     RSS of new replies, for a feed reader
//
// The page can be added to a phone's Home Screen, where it's an app that gets
// notifications. What runs in the browser for that is in review-app/, which the
// build puts next to the other static files.
//
// A feed reader can't sign in, so the feed's address is the secret. It can only
// be read: the page needs the sign-in.

import { allowedByAccess } from './access';
import type { Comment } from './comments';
import { deliverDue, queue } from './delivery';
import { hexToBytes, hmacKey } from './github';
import { toHex } from './keys';
import { changeSubscription, pushKey } from './push';
import { AS_CONTEXT, Env, Json, getSelf, readAsset } from './types';

const FEED_PURPOSE = new TextEncoder().encode('feed of replies');

type Row = Comment & { inbox: string; like_id: string | null; shown: number; changed_at: number };

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
const slugOf = (note: string) => new URL(note).pathname.split('/').at(-2);

async function feedToken(env: Env): Promise<string> {
  // Derived, so that it isn't one more secret to set up.
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(env.GITHUB_WEBHOOK_SECRET), FEED_PURPOSE)));
}

function replyHtml(c: Row, titles: Map<string, string>): string {
  const button = (like: number, label: string) => `<button name="like" value="${like}">${label}</button>`;
  const actions = c.shown
    ? `${button(0, 'Unlike')} ♥ Liked, and shown on the site`
    : c.like_id
      ? `${button(1, 'Show again')} ${button(0, 'Unlike')} ♥ Edited since you liked it, so not shown`
      : button(1, '♥ Like');
  return `<article>
<p><strong>${esc(c.name)}</strong> ${esc(c.handle)} · <a href="${esc(c.url)}" rel="noreferrer">${new Date(c.published).toISOString().slice(0, 10)}</a>
· on <a href="${esc(c.note)}">${esc(titles.get(c.note) ?? slugOf(c.note))}</a></p>
<blockquote>${esc(c.text)}</blockquote>
<form method="post"><input type="hidden" name="id" value="${esc(c.id)}"><input type="hidden" name="version" value="${c.changed_at}">
${actions}</form>
</article>`;
}

async function reviewPage(env: Env, origin: string): Promise<Response> {
  const [{ results }, feed, token, key] = await Promise.all([
    env.DB.prepare("SELECT * FROM comments WHERE source = 'fediverse' ORDER BY changed_at DESC LIMIT 200").all<Row>(),
    readAsset(env, '/feed.json'),
    feedToken(env),
    pushKey(env),
  ]);
  const titles = new Map<string, string>(
    (feed?.items ?? []).flatMap((r: Json) => (r.title ? [[r.url, r.title]] : [])),
  );
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Replies · hrmnn.net</title>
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
<h1>Replies on the Fediverse</h1>
<p>Liking one as @janh also shows it under the note. Like replies on Bluesky in its app.</p>
<p id="push" data-key="${key}"><button hidden></button> <span>To get notifications on an iPhone, add this page to the Home Screen and open it from there.</span></p>
${results.map((c) => replyHtml(c, titles)).join('\n') || '<p>None yet.</p>'}
<p><a href="${origin}/replies/${token}.xml">RSS feed of new replies</a> (keep its address private)</p>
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
  if (request.method === 'GET' || request.method === 'HEAD') return reviewPage(env, origin);

  // The sign-in is a cookie, so make sure it's our own page that's asking.
  if (request.headers.get('origin') !== origin) return new Response('Forbidden', { status: 403 });
  if (pathname === '/review/push') return changeSubscription(request, env);
  const form = await request.formData();
  const wanted = String(form.get('like'));
  if (wanted !== '0' && wanted !== '1') return new Response('Bad Request', { status: 400 });
  // Only the version that was on the page: if the reply was edited since,
  // nothing happens and the page comes back with the new text.
  const c = await env.DB.prepare("SELECT * FROM comments WHERE id = ?1 AND changed_at = ?2 AND source = 'fediverse'")
    .bind(String(form.get('id')), Number(form.get('version'))).first<Row>();
  const statements = c ? await (wanted === '1' ? like : unlike)(env, c, Date.now()) : [];
  if (statements.length > 0) {
    await env.DB.batch(statements);
    ctx.waitUntil(deliverDue(env));
  }
  return new Response(null, { status: 303, headers: { location: `${origin}/review` } });
}

export async function repliesFeed(env: Env, origin: string, token: string): Promise<Response> {
  const mac = hexToBytes(token);
  const valid = mac && env.GITHUB_WEBHOOK_SECRET
    && (await crypto.subtle.verify('HMAC', await hmacKey(env.GITHUB_WEBHOOK_SECRET), mac, FEED_PURPOSE));
  if (!valid) return new Response('Not Found', { status: 404 });

  const { results } = await env.DB.prepare(
    "SELECT * FROM comments WHERE source = 'fediverse' ORDER BY changed_at DESC LIMIT 50",
  ).all<Row>();
  const items = results.map((c) => `<item>
<title>${esc(`${c.name} (${c.handle}) on ${slugOf(c.note)}`)}</title>
<link>${origin}/review</link>
<guid isPermaLink="false">${esc(`${c.id}#${c.changed_at}`)}</guid>
<pubDate>${new Date(c.changed_at).toUTCString()}</pubDate>
<description>${esc(esc(c.text).replace(/\n/g, '<br>'))}</description>
</item>`);
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel><title>Replies on the Fediverse · hrmnn.net</title><link>${origin}/review</link>
<description>Replies to the notes, to like and show on the site.</description>
${items.join('\n')}
</channel></rss>
`;
  return new Response(xml, {
    headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}
