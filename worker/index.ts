// Entry point. The site, including every ActivityPub document (actor, WebFinger,
// outbox, Notes), is static and served straight from the assets. Only the
// paths listed in wrangler.toml's run_worker_first reach this code:
//
//   POST /inbox                 receive follows and replies         (inbox.ts)
//   GET  /janh/followers        follower count                      (below)
//   GET  /janh/comments/<slug>  the replies shown on a note's page  (comments.ts)
//   GET  /janh/quotes/<id>      approval of a quote                 (quotes.ts)
//   ...  /review                what arrived, behind a sign-in      (review.ts)
//   ...  /review/push           turn notifications on or off        (push.ts)
//   POST /hooks/deployed        CI deployed: send what changed      (github.ts)
//
// Whatever has to be sent goes through one Durable Object, Sender (sender.ts), which
// is idle when there's nothing to send. The only thing on a schedule is an hourly
// check of the comments from Bluesky, which doesn't tell us when a reply is deleted.
//
// The Bluesky account's server (pds/) calls BlueskyLikes when the likes there
// change. Only Workers of this Cloudflare account can.

import { WorkerEntrypoint } from 'cloudflare:workers';
import { type LikesPage, collectBluesky, comments, likesChanged } from './comments';
import { deployedHook } from './github';
import { inbox } from './inbox';
import { quoteApproval } from './quotes';
import { review } from './review';
import { AS_CONTEXT, Env, apJson, getSelf } from './types';

export { Sender } from './sender';

async function followers(env: Env): Promise<Response> {
  const self = await getSelf(env);
  const row = await env.DB.prepare('SELECT count(*) AS n FROM followers').first<{ n: number }>();
  // The count only: who follows whom isn't published.
  return apJson({ '@context': AS_CONTEXT, id: self.followers, type: 'OrderedCollection', totalItems: row?.n ?? 0 });
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method Not Allowed', { status: 405, headers: { allow } });
}

export class BlueskyLikes extends WorkerEntrypoint<Env> {
  async changed(likes: LikesPage): Promise<void> {
    console.log(`likes: ${JSON.stringify(await likesChanged(this.env, likes))}`);
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    const reading = request.method === 'GET' || request.method === 'HEAD';
    try {
      switch (pathname) {
        case '/inbox':
          return request.method === 'POST' ? await inbox(request, env, ctx) : methodNotAllowed('POST');
        case '/janh/followers':
          return reading ? await followers(env) : methodNotAllowed('GET');
        case '/hooks/deployed':
          return request.method === 'POST' ? await deployedHook(request, env) : methodNotAllowed('POST');
        case '/review':
          return reading || request.method === 'POST' ? await review(request, env, ctx) : methodNotAllowed('GET, POST');
        case '/review/push':
          return ['POST', 'DELETE'].includes(request.method) ? await review(request, env, ctx) : methodNotAllowed('POST, DELETE');
      }
      const slug = pathname.match(/^\/janh\/comments\/([\w-]+)$/)?.[1];
      if (slug) return reading ? await comments(env, slug) : methodNotAllowed('GET');
      const quote = pathname.match(/^\/janh\/quotes\/([0-9a-f]+)$/)?.[1];
      if (quote) return reading ? await quoteApproval(env, quote) : methodNotAllowed('GET');
    } catch (e) {
      console.log(`error handling ${request.method} ${pathname}: ${(e as Error).stack}`);
      return new Response('Internal Server Error', { status: 500 });
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(collectBluesky(env).then((report) => console.log(`comments: ${JSON.stringify(report)}`)));
  },
} satisfies ExportedHandler<Env>;
