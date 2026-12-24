import type { Sender } from './sender.ts';

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  AP_PRIVATE_KEY: string;
  SENDER: DurableObjectNamespace<Sender>;
  // Its tag is the CI run that deployed it.
  VERSION: WorkerVersionMetadata;
  // The Bluesky account the notes are posted to, and its server.
  BLUESKY_DID: string;
  BLUESKY_PDS: string;
  // Optional: without it, nothing is posted to Bluesky.
  BLUESKY_APP_PASSWORD?: string;
  // Optional: the Cloudflare Access application in front of /review (its team's
  // domain and its audience tag). Without them, the page is closed.
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  // Optional: how many deliveries one run may send. The default stays under the
  // Workers Free limit of 50 outbound requests per invocation.
  DELIVERY_BATCH?: string;
  // Optional, for the tests: see CREATE_GAP_MS in delivery.ts.
  CREATE_GAP_MS?: string;
}

export const AS_CONTEXT = 'https://www.w3.org/ns/activitystreams';
export const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
export const AP_CONTENT_TYPE = 'application/activity+json';
export const USER_AGENT = 'hrmnn.net-activitypub/1.0 (+https://hrmnn.net)';

export type Json = Record<string, any>;

// Where the build puts our actor (ACTOR_URL in activitypub.py).
export const ACTOR_PATH = '/janh/actor';

export function apJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': AP_CONTENT_TYPE },
  });
}

// Read a JSON file from the deployed static site. The host is ignored by the
// assets binding; only the path matters.
export async function readAsset(env: Env, path: string): Promise<Json | null> {
  const res = await env.ASSETS.fetch(new Request(`https://assets.invalid${path}`));
  if (!res.ok) return null;
  return res.json();
}

// The few facts about ourselves the Worker needs, read from the static actor
// (ACTOR_PATH, written by activitypub.py) so they're defined in one place.
export interface Self {
  actor: string;
  keyId: string;
  inbox: string;
  followers: string;
}

let cachedSelf: Promise<Self> | null = null;

export function getSelf(env: Env): Promise<Self> {
  cachedSelf ??= readAsset(env, ACTOR_PATH).then((a) => {
    if (!a?.publicKey?.id) {
      cachedSelf = null;
      throw new Error(`${ACTOR_PATH} missing or has no publicKey (commit ap_public.pem)`);
    }
    return { actor: a.id, keyId: a.publicKey.id, inbox: a.inbox, followers: a.followers };
  });
  return cachedSelf;
}

export function idOf(x: unknown): string | undefined {
  if (typeof x === 'string') return x;
  if (x && typeof x === 'object' && typeof (x as Json).id === 'string') return (x as Json).id;
  return undefined;
}

// Is this an https URL, and on the same host as `of`?
export function sameHost(url: unknown, of: string): url is string {
  try {
    const u = new URL(url as string);
    return u.protocol === 'https:' && u.host === new URL(of).host;
  } catch {
    return false;
  }
}
