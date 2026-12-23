// jan.hrmnn.net: the server (PDS) behind the Bluesky account @jan.hrmnn.net.
// All of it is Cirrus (https://github.com/ascorbic/cirrus), except for two things:
//
// - The front page, since people who open the handle as a web address want the
//   notes.
// - When the account likes or unlikes something, the Worker behind the notes is
//   told, since the replies it likes are shown there (worker/comments.ts).
import pds from '@getcirrus/pds';

export { AccountDurableObject, SpaceDurableObject, SpaceIndexDurableObject } from '@getcirrus/pds';

const HOME = 'https://hrmnn.net/notes/';
const WRITES = /^\/xrpc\/com\.atproto\.repo\.(createRecord|putRecord|deleteRecord|applyWrites)$/;

type Env = Parameters<typeof pds.fetch>[1] & {
  COMMENTS: { changed(): Promise<void> }; // BlueskyLikes in worker/index.ts
};

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/') return Response.redirect(HOME, 302);
    if (request.method !== 'POST' || !WRITES.test(pathname)) return pds.fetch(request, env, ctx);

    const body = request.clone().text();
    const response = await pds.fetch(request, env, ctx);
    // Afterwards and on its own, so trouble there never affects the account.
    ctx.waitUntil(
      (async () => {
        if ((await body).includes('app.bsky.feed.like') && response.ok) await env.COMMENTS.changed();
      })().catch((e) => console.log(`comments: ${(e as Error).message}`)),
    );
    return response;
  },
} satisfies ExportedHandler<Env>;
