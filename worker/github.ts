// POST /hooks/deployed: CI says that it has deployed the site (the `announce` job
// in .github/workflows/build.yaml), so what changed can be sent. The request
// carries a token in which GitHub states which run it comes from, so there's no
// secret to share. https://docs.github.com/en/actions/concepts/security/openid-connect
//
// A deploy takes a moment to arrive everywhere, and comparing with the old files
// would find nothing to send. So the version is tagged with the run that made it,
// and until that one is live the answer is 503, and CI asks again.

import { verifiedClaims } from './jwt';
import { sender } from './sender';
import { Env } from './types';

export const ISSUER = 'https://token.actions.githubusercontent.com';
export const AUDIENCE = 'https://ap.hrmnn.net';
const REPOSITORY = 'jhrmnn/jhrmnn.github.io';

export async function deployedHook(request: Request, env: Env): Promise<Response> {
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  const claims = token && (await verifiedClaims(token, ISSUER, AUDIENCE, `${ISSUER}/.well-known/jwks`));
  // Pull requests get tokens too, but not for main.
  if (!claims || claims.repository !== REPOSITORY || claims.ref !== 'refs/heads/main') {
    return new Response('Unauthorized\n', { status: 401 });
  }
  if (!(await sender(env).deployed(String(claims.run_id)))) {
    return new Response('Not live yet\n', { status: 503 });
  }
  return new Response('Sending what changed\n', { status: 202 });
}
