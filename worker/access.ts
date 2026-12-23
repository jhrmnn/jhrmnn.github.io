// Who may see /review: people Cloudflare Access let in. Access puts a signed
// token on each request it lets through. Checking it here means the page stays
// closed if Access is misconfigured, turned off or bypassed.
// https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/

import { b64ToBytes } from './keys';
import { Env, Json } from './types';

const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

const fromB64url = (s: string) => b64ToBytes(s.replace(/-/g, '+').replace(/_/g, '/'));
const parse = (s: string): Json => JSON.parse(new TextDecoder().decode(fromB64url(s)));

export async function allowedByAccess(request: Request, env: Env): Promise<boolean> {
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN.trim().replace(/^https:\/\/|\/+$/g, '')}`;
  try {
    const [head, body, signature] = token.split('.');
    const { alg, kid } = parse(head);
    const claims = parse(body);
    const now = Date.now() / 1000;
    if (alg !== 'RS256' || claims.iss !== issuer || ![claims.aud].flat().includes(env.ACCESS_AUD.trim())) return false;
    if (!(claims.exp > now) || claims.nbf > now + 60) return false;

    const res = await fetch(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
    const { keys } = await res.json<{ keys: (JsonWebKey & { kid: string })[] }>();
    const jwk = keys.find((k) => k.kid === kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, RS256, false, ['verify']);
    return await crypto.subtle.verify(RS256.name, key, fromB64url(signature), new TextEncoder().encode(`${head}.${body}`));
  } catch (e) {
    console.log(`access: ${(e as Error).message}`);
    return false;
  }
}
