// Entry point for ap.hrmnn.net. Every ActivityPub document (actor, WebFinger,
// outbox, Notes) is static and served straight from the assets. Only the
// paths listed in wrangler.toml's run_worker_first reach this code:
//
//   GET  /                 redirect to the website               (below)
//   POST /inbox            receive Follow / Undo / Delete      (inbox.ts)
//   GET  /followers        follower count                      (below)
//   POST /hooks/github     deploy finished: announce changes   (github.ts)
//
// The cron trigger retries failed deliveries and re-runs the (idempotent) sync
// in case a webhook was missed.

import { deliverDue, prune } from './delivery';
import { githubHook, runSync } from './github';
import { inbox } from './inbox';
import { AS_CONTEXT, Env, apJson, getSelf } from './types';

const WEBSITE = 'https://hrmnn.net/';

async function followers(env: Env): Promise<Response> {
  const self = await getSelf(env);
  const row = await env.DB.prepare('SELECT count(*) AS n FROM followers').first<{ n: number }>();
  // The count only: who follows whom isn't published.
  return apJson({ '@context': AS_CONTEXT, id: self.followers, type: 'OrderedCollection', totalItems: row?.n ?? 0 });
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method Not Allowed', { status: 405, headers: { allow } });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      switch (pathname) {
        case '/':
          // Someone opening ap.hrmnn.net in a browser: send them to the website.
          return Response.redirect(WEBSITE, 301);
        case '/inbox':
          return request.method === 'POST' ? await inbox(request, env, ctx) : methodNotAllowed('POST');
        case '/followers':
          return request.method === 'GET' || request.method === 'HEAD' ? await followers(env) : methodNotAllowed('GET');
        case '/hooks/github':
          return request.method === 'POST' ? await githubHook(request, env, ctx) : methodNotAllowed('POST');
      }
    } catch (e) {
      console.log(`error handling ${request.method} ${pathname}: ${(e as Error).stack}`);
      return new Response('Internal Server Error', { status: 500 });
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await runSync(env);
        await deliverDue(env);
        await prune(env);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
