// jan.hrmnn.net: the server (PDS) behind the Bluesky account @jan.hrmnn.net.
// All of it is Cirrus (https://github.com/ascorbic/cirrus), except for two things:
//
// - The front page, since people who open the handle as a web address want the
//   notes.
// - When the account likes or unlikes something, its latest likes are sent to the
//   Worker behind the notes, since the replies it likes are shown there
//   (worker/comments.ts).
import pds from '@getcirrus/pds';

export { AccountDurableObject, SpaceDurableObject, SpaceIndexDurableObject } from '@getcirrus/pds';

const HOME = 'https://hrmnn.net/notes/';
const WRITES = /^\/xrpc\/com\.atproto\.repo\.(createRecord|putRecord|deleteRecord|applyWrites)$/;

type Env = Parameters<typeof pds.fetch>[1] & {
  DID: string;
  COMMENTS: { changed(likes: unknown): Promise<void> }; // BlueskyLikes in worker/index.ts
};

// The account's likes, newest first, asked for here rather than over the network,
// where a Worker can't reach itself. All of them, so that taking back an old one is
// noticed too, up to a limit since CPU time is short on Workers Free.
const MAX_PAGES = 10; // of 100
type Page = { records: unknown[]; cursor?: string };

async function latestLikes(origin: string, env: Env, ctx: ExecutionContext): Promise<Page> {
  const query = new URLSearchParams({ repo: env.DID, collection: 'app.bsky.feed.like', limit: '100' });
  const records: unknown[] = [];
  for (let i = 0; i < MAX_PAGES; i++) {
    const response = await pds.fetch(new Request(`${origin}/xrpc/com.atproto.repo.listRecords?${query}`), env, ctx);
    if (!response.ok) throw new Error(`listRecords: ${response.status} ${await response.text()}`);
    const page = await response.json<Page>();
    records.push(...page.records);
    if (!page.cursor) return { records };
    query.set('cursor', page.cursor);
  }
  return { records, cursor: query.get('cursor')! };
}

export default {
  async fetch(request, env, ctx) {
    const { origin, pathname } = new URL(request.url);
    if (pathname === '/') return Response.redirect(HOME, 302);
    if (request.method !== 'POST' || !WRITES.test(pathname)) return pds.fetch(request, env, ctx);

    const body = request.clone().text();
    const response = await pds.fetch(request, env, ctx);
    // Afterwards and on its own, so trouble there never affects the account.
    ctx.waitUntil(
      (async () => {
        if (!(await body).includes('app.bsky.feed.like') || !response.ok) return;
        await env.COMMENTS.changed(await latestLikes(origin, env, ctx));
      })().catch((e) => console.log(`comments: ${(e as Error).message}`)),
    );
    return response;
  },
} satisfies ExportedHandler<Env>;
