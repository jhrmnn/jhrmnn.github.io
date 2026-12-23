// jan.hrmnn.net: the server (PDS) behind the Bluesky account @jan.hrmnn.net.
// All of it is Cirrus (https://github.com/ascorbic/cirrus); only the front page
// is ours, since people who open the handle as a web address want the notes.
import pds from '@getcirrus/pds';

export { AccountDurableObject, SpaceDurableObject, SpaceIndexDurableObject } from '@getcirrus/pds';

const HOME = 'https://hrmnn.net/notes/';

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/') return Response.redirect(HOME, 302);
    return pds.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Parameters<typeof pds.fetch>[1] & object>;
