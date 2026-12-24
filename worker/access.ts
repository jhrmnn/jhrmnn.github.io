// Who may see /review: people Cloudflare Access let in. Access puts a signed
// token on each request it lets through. Checking it here means the page stays
// closed if Access is misconfigured, turned off or bypassed.
// https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/

import { verifiedClaims } from './jwt';
import { Env } from './types';

export async function allowedByAccess(request: Request, env: Env): Promise<boolean> {
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN.trim().replace(/^https:\/\/|\/+$/g, '')}`;
  return (await verifiedClaims(token, issuer, env.ACCESS_AUD.trim(), `${issuer}/cdn-cgi/access/certs`)) !== null;
}
