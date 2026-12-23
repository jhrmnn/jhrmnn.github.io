// POST /hooks/github: the repository's webhook for `deployment_status`
// events. When the `deploy` job (GitHub environment "production") succeeds,
// the new static files are live, so sync and send right away. The payload is
// only a trigger: sync reads the deployed files, not the event.

import { syncBluesky } from './bluesky';
import { deliverDue } from './delivery';
import { sync } from './sync';
import { Env } from './types';

const ENVIRONMENT = 'production';

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^([0-9a-f]{2})+$/i.test(hex)) return null;
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}

export function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// Check X-Hub-Signature-256 (HMAC-SHA256 of the raw body) in constant time.
export async function verifyGitHubSignature(secret: string, body: string, header: string | null): Promise<boolean> {
  if (!secret || !header?.startsWith('sha256=')) return false;
  const mac = hexToBytes(header.slice('sha256='.length));
  if (!mac) return false;
  return crypto.subtle.verify('HMAC', await hmacKey(secret), mac, new TextEncoder().encode(body));
}

export async function runSync(env: Env, budget?: number): Promise<void> {
  const report = await sync(env);
  console.log(`sync: ${JSON.stringify(report)}`);
  // At the same time, since delivering can take a while. Trouble with Bluesky
  // never holds up the Fediverse.
  await Promise.all([
    deliverDue(env, budget).then((sent) => console.log(`deliver: ${JSON.stringify(sent)}`)),
    syncBluesky(env).then(
      (done) => console.log(`bluesky: ${JSON.stringify(done)}`),
      (e) => console.log(`bluesky: ${(e as Error).message}`),
    ),
  ]);
}

export async function githubHook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await request.text();
  if (!(await verifyGitHubSignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get('x-hub-signature-256')))) {
    return new Response('Unauthorized', { status: 401 });
  }
  const event = request.headers.get('x-github-event');
  if (event === 'ping') return new Response('pong');
  if (event !== 'deployment_status') return new Response(null, { status: 204 });

  const payload = JSON.parse(body);
  if (payload.deployment_status?.state !== 'success' || payload.deployment?.environment !== ENVIRONMENT) {
    return new Response(null, { status: 204 });
  }
  ctx.waitUntil(runSync(env));
  return new Response(null, { status: 202 });
}
