// Approving comments (comments.ts):
//
//   GET  /review                  the comments, with buttons (behind Access)
//   POST /review                  approve or reject one
//   GET  /pending/<token>.xml     RSS of what's waiting, for a feed reader
//
// A feed reader can't sign in, so the feed's address is the secret. It can only
// be read: the review page needs the sign-in.

import { allowedByAccess } from './access';
import type { Comment } from './comments';
import { hexToBytes, hmacKey } from './github';
import { toHex } from './keys';
import { Env, Json, readAsset } from './types';

const DECISIONS = ['approved', 'rejected'];
const FEED_PURPOSE = new TextEncoder().encode('feed of pending comments');

type Row = Comment & { status: string; changed_at: number };

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);

async function feedToken(env: Env): Promise<string> {
  // Derived, so that it isn't one more secret to set up.
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(env.GITHUB_WEBHOOK_SECRET), FEED_PURPOSE)));
}

function commentHtml(c: Row, pages: Map<string, Json>): string {
  const page = pages.get(c.note);
  const button = (status: string, label: string) =>
    c.status === status ? '' : `<button name="status" value="${status}">${label}</button> `;
  return `<article>
<p><strong>${esc(c.name)}</strong> ${esc(c.handle)} · <a href="${esc(c.url)}" rel="noreferrer">${esc(new Date(c.published).toISOString().slice(0, 10))} on ${c.source === 'bluesky' ? 'Bluesky' : 'the Fediverse'}</a>
· on <a href="${esc(page?.url ?? c.note)}">${esc(page?.title ?? c.note.split('/').pop())}</a></p>
<blockquote>${esc(c.text)}</blockquote>
<form method="post"><input type="hidden" name="id" value="${esc(c.id)}"><input type="hidden" name="version" value="${c.changed_at}">
${button('approved', 'Approve')}${button('rejected', c.status === 'approved' ? 'Remove' : 'Reject')}</form>
</article>`;
}

async function reviewPage(env: Env, origin: string): Promise<Response> {
  const [{ results }, feed, token] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM comments ORDER BY status = 'pending' DESC, changed_at DESC LIMIT 200`,
    ).all<Row>(),
    readAsset(env, '/feed.json'),
    feedToken(env),
  ]);
  const pages = new Map<string, Json>((feed?.items ?? []).map((r: Json) => [r._activitypub?.note, r]));
  const section = (status: string, title: string) => {
    const list = results.filter((c) => c.status === status);
    return `<h2>${title} (${list.length})</h2>\n${list.map((c) => commentHtml(c, pages)).join('\n')}`;
  };
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Comments · hrmnn.net</title>
<style>
:root { color-scheme: light dark }
body { font-family: sans-serif; line-height: 1.5; max-width: 37.5em; margin: 0 auto; padding: 0 5px 30px; overflow-wrap: anywhere }
article { margin-bottom: 2em }
article p { margin: 0 }
blockquote { white-space: pre-wrap; margin: .5em 0; padding-left: 1em; border-left: 2px solid #999 }
button { font: inherit; padding: .3em 1em }
</style>
<h1>Comments</h1>
${section('pending', 'Waiting')}
${section('approved', 'Shown')}
${section('rejected', 'Rejected')}
<p><a href="${origin}/pending/${token}.xml">RSS feed of what's waiting</a> (keep its address private)</p>
`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'referrer-policy': 'same-origin',
    },
  });
}

export async function review(request: Request, env: Env): Promise<Response> {
  if (!(await allowedByAccess(request, env))) return new Response('Forbidden', { status: 403 });
  const { origin } = new URL(request.url);
  if (request.method !== 'POST') return reviewPage(env, origin);

  // The sign-in is a cookie, so make sure it's our own page that's asking.
  if (request.headers.get('origin') !== origin) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const status = String(form.get('status'));
  if (!DECISIONS.includes(status)) return new Response('Bad Request', { status: 400 });
  // Only the version that was on the page: if the comment was edited since, it
  // stays pending and the page comes back with the new text.
  await env.DB.prepare('UPDATE comments SET status = ?1 WHERE id = ?2 AND changed_at = ?3')
    .bind(status, String(form.get('id')), Number(form.get('version'))).run();
  return new Response(null, { status: 303, headers: { location: `${origin}/review` } });
}

export async function pendingFeed(env: Env, origin: string, token: string): Promise<Response> {
  const mac = hexToBytes(token);
  const valid = mac && env.GITHUB_WEBHOOK_SECRET
    && (await crypto.subtle.verify('HMAC', await hmacKey(env.GITHUB_WEBHOOK_SECRET), mac, FEED_PURPOSE));
  if (!valid) return new Response('Not Found', { status: 404 });

  const { results } = await env.DB.prepare(
    "SELECT * FROM comments WHERE status = 'pending' ORDER BY changed_at DESC LIMIT 50",
  ).all<Row>();
  const items = results.map((c) => `<item>
<title>${esc(`${c.name} (${c.handle}) on ${c.note.split('/').pop()}`)}</title>
<link>${origin}/review</link>
<guid isPermaLink="false">${esc(`${c.id}#${c.changed_at}`)}</guid>
<pubDate>${new Date(c.changed_at).toUTCString()}</pubDate>
<description>${esc(esc(c.text).replace(/\n/g, '<br>'))}</description>
</item>`);
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel><title>Comments waiting · hrmnn.net</title><link>${origin}/review</link>
<description>Comments on the notes to approve or reject.</description>
${items.join('\n')}
</channel></rss>
`;
  return new Response(xml, {
    headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}
