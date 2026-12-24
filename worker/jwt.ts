// Signed tokens (JWT, RS256) from services that publish their keys: Cloudflare
// Access (access.ts) and GitHub Actions (github.ts).

import { fromB64url } from './keys';
import { Json } from './types';

const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

const parse = (s: string): Json => JSON.parse(new TextDecoder().decode(fromB64url(s)));

// What a token says, if `issuer` made it for `audience`, it's current, and it's
// signed with one of the keys at `keysUrl`. Otherwise null.
export async function verifiedClaims(token: string, issuer: string, audience: string, keysUrl: string): Promise<Json | null> {
  try {
    const [head, body, signature] = token.split('.');
    const { alg, kid } = parse(head);
    const claims = parse(body);
    const now = Date.now() / 1000;
    if (alg !== 'RS256' || claims.iss !== issuer || ![claims.aud].flat().includes(audience)) return null;
    if (!(claims.exp > now) || claims.nbf > now + 60) return null;

    const res = await fetch(keysUrl, { signal: AbortSignal.timeout(10_000) });
    const { keys } = await res.json<{ keys: (JsonWebKey & { kid: string })[] }>();
    const jwk = keys.find((k) => k.kid === kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, RS256, false, ['verify']);
    const valid = await crypto.subtle.verify(RS256.name, key, fromB64url(signature), new TextEncoder().encode(`${head}.${body}`));
    return valid ? claims : null;
  } catch (e) {
    console.log(`token from ${issuer}: ${(e as Error).message}`);
    return null;
  }
}
