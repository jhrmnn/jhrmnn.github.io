// What others post on the Fediverse that's for @janh (posts.ts): one list, whatever
// kind of post it is, with buttons to like a post as @janh and to archive it.
// Liking some also shows them on the site (comments.ts). Replies on Bluesky are
// liked in its app instead.
//
//   GET  /review                  the list, or the archive with ?archived (behind Access)
//   POST /review                  like, unlike, archive or bring back a post
//   ...  /review/push             turn notifications on or off (push.ts)
//
// The page can be added to a phone's Home Screen, where it's an app that gets
// notifications. What runs in the browser for that is in review-app/, which the
// build puts next to the other static files.

import { allowedByAccess } from './access';
import { isComment } from './comments';
import { queue } from './delivery';
import { type StoredPost, attachmentsOf, factsOf, titlesOf } from './posts';
import { changeSubscription, pushKey } from './push';
import { wake } from './sender';
import { AS_CONTEXT, Env, getSelf, readAsset } from './types';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);

const link = ({ url, label }: { url: string; label: string }) =>
  (url.startsWith('https://') ? `<a href="${esc(url)}" rel="noreferrer">${esc(label)}</a>` : esc(label));

function postHtml(p: StoredPost, self: string, titles: Map<string, string>): string {
  const button = (name: string, value: number, label: string) => `<button name="${name}" value="${value}">${label}</button>`;
  const onSite = isComment(p);
  const actions = p.liked
    ? `${button('like', 0, 'Unlike')} ♥ Liked${onSite ? ', and shown on the site' : ''}`
    : p.like_id
      ? `${onSite ? `${button('like', 1, 'Show again')} ` : ''}${button('like', 0, 'Unlike')} ♥ Edited since you liked it${onSite ? ', so not shown' : ''}`
      : button('like', 1, onSite ? '♥ Like and show on the site' : '♥ Like');
  const facts = factsOf(p, self, titles).map((f) => esc(f.text) + (f.link ? ` ${link(f.link)}` : ''));
  const attachments = attachmentsOf(p);
  return `<article>
<p><strong>${esc(p.name)}</strong> ${esc(p.handle)} · ${link({ url: p.url, label: new Date(p.published).toISOString().slice(0, 10) })}</p>
<p class="facts">${facts.join(' · ')}</p>
<blockquote>${esc(p.text || '(no text)')}</blockquote>
${attachments.length > 0 ? `<p>Attached: ${attachments.map(link).join(', ')}</p>` : ''}
<form method="post"><input type="hidden" name="id" value="${esc(p.id)}"><input type="hidden" name="version" value="${p.changed_at}">
${p.archived ? button('archive', 0, 'Back to the list') : button('archive', 1, 'Archive')} ${actions}</form>
</article>`;
}

async function reviewPage(env: Env, archived: boolean): Promise<Response> {
  const [{ results }, { actor }, feed, key] = await Promise.all([
    env.DB.prepare("SELECT * FROM posts WHERE source = 'fediverse' AND archived = ?1 ORDER BY changed_at DESC LIMIT 200")
      .bind(archived ? 1 : 0).all<StoredPost>(),
    getSelf(env),
    readAsset(env, '/feed.json'),
    pushKey(env),
  ]);
  const titles = titlesOf(feed);
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${archived ? 'Archive' : 'Fediverse'} · hrmnn.net</title>
<link rel="manifest" href="/review.webmanifest">
<link rel="apple-touch-icon" href="/janh/profile-pic-web.png">
<script type="module" src="/review.js"></script>
<style>
:root { color-scheme: light dark }
body { font-family: sans-serif; line-height: 1.5; max-width: 37.5em; margin: 0 auto; padding: 0 5px 30px; overflow-wrap: anywhere }
article { margin: 2em 0 }
article p { margin: 0 }
.facts { font-size: .9em; opacity: .75 }
blockquote { white-space: pre-wrap; margin: .5em 0; padding-left: 1em; border-left: 2px solid #999 }
button { font: inherit; padding: .3em 1em; margin: .2em 0 }
#pull { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); padding: .2em 1em; border-radius: 1em; background: #555; color: #fff }
</style>
<h1>${archived ? 'Archive' : '@janh on the Fediverse'}</h1>
<p>${archived ? '<a href="/review">Back to the list</a>' : 'Posts that mention @janh, or reply to or quote a note. <a href="/review?archived">Archive</a>'}</p>
<p id="push" data-key="${key}"><button hidden></button> <span>To get notifications on an iPhone, add this page to the Home Screen and open it from there.</span></p>
<main>
${results.map((p) => postHtml(p, actor, titles)).join('\n') || '<p>Nothing here.</p>'}
</main>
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

// Send the author a Like, unless they have one already.
async function like(env: Env, p: StoredPost, now: number): Promise<D1PreparedStatement[]> {
  const { actor } = await getSelf(env);
  const id = p.like_id ?? `${actor}#likes/${crypto.randomUUID()}`;
  const activity = { '@context': AS_CONTEXT, id, type: 'Like', actor, to: [p.author], object: p.id };
  return [
    env.DB.prepare('UPDATE posts SET liked = 1, like_id = ?1 WHERE id = ?2').bind(id, p.id),
    ...(p.like_id ? [] : queue(env, [activity], [{ activity: id, inbox: p.inbox! }], now)),
  ];
}

// Take the Like back.
async function unlike(env: Env, p: StoredPost, now: number): Promise<D1PreparedStatement[]> {
  if (!p.like_id) return [];
  const { actor } = await getSelf(env);
  const id = `${p.like_id}/undo`;
  const activity = {
    '@context': AS_CONTEXT,
    id,
    type: 'Undo',
    actor,
    to: [p.author],
    object: { id: p.like_id, type: 'Like', actor, object: p.id },
  };
  return [
    env.DB.prepare('UPDATE posts SET liked = 0, like_id = NULL WHERE id = ?1').bind(p.id),
    // If the Like is still waiting to be retried, it mustn't arrive after this.
    env.DB.prepare('DELETE FROM deliveries WHERE activity = ?1').bind(p.like_id),
    ...queue(env, [activity], [{ activity: id, inbox: p.inbox! }], now),
  ];
}

export async function review(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!(await allowedByAccess(request, env))) return new Response('Forbidden', { status: 403 });
  const { origin, pathname, searchParams } = new URL(request.url);
  const archived = searchParams.has('archived');
  if (request.method === 'GET' || request.method === 'HEAD') return reviewPage(env, archived);

  // The sign-in is a cookie, so make sure it's our own page that's asking.
  if (request.headers.get('origin') !== origin) return new Response('Forbidden', { status: 403 });
  if (pathname === '/review/push') return changeSubscription(request, env);
  const form = await request.formData();
  const [action, wanted] = ['like', 'archive'].map((k) => [k, form.get(k)]).find(([, v]) => v !== null) ?? [];
  if (wanted !== '0' && wanted !== '1') return new Response('Bad Request', { status: 400 });
  // Only the version that was on the page: if the post was edited since, nothing
  // happens and the page comes back with the new text.
  const p = await env.DB.prepare("SELECT * FROM posts WHERE id = ?1 AND changed_at = ?2 AND source = 'fediverse'")
    .bind(String(form.get('id')), Number(form.get('version'))).first<StoredPost>();
  if (p && action === 'archive') {
    await env.DB.prepare('UPDATE posts SET archived = ?1 WHERE id = ?2').bind(Number(wanted), p.id).run();
  } else if (p) {
    const statements = await (wanted === '1' ? like : unlike)(env, p, Date.now());
    if (statements.length > 0) {
      await env.DB.batch(statements);
      ctx.waitUntil(wake(env));
    }
  }
  return new Response(null, { status: 303, headers: { location: `${origin}/review${archived ? '?archived' : ''}` } });
}
