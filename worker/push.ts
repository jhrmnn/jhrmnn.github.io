// Notifications of new replies on the devices where they were turned on, on the
// review page (review.ts, review-app/). This is Web Push: each browser has a
// push service (Apple's on an iPhone) that takes messages for it. They're
// encrypted for the device (RFC 8291), so the service can't read them, and signed
// with a key that the subscription is bound to (VAPID, RFC 8292).

import { bytesToB64url, fromB64url, sha256, toHex } from './keys';
import { Env, Json, USER_AGENT } from './types';

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;
const ES256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const KEY = 'push key'; // in `meta`
const CONTACT = 'https://hrmnn.net'; // whom a push service can turn to; Apple requires one
const KEEP_S = 7 * 24 * 60 * 60; // for a device that's off
const TIMEOUT_MS = 10_000;

export interface Message {
  id: string; // a message replaces an earlier one with the same id
  title: string;
  body: string;
}

export interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const publicBytes = async (key: CryptoKey) => new Uint8Array((await crypto.subtle.exportKey('raw', key)) as ArrayBuffer);

// ------------------------------------------------------------------- signing

// Made on first use rather than set up as a secret: all it's good for is sending
// to the devices stored next to it.
async function signingKey(env: Env): Promise<JsonWebKey> {
  const stored = () => env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind(KEY).first<string>('value');
  let jwk = await stored();
  if (!jwk) {
    const pair = (await crypto.subtle.generateKey(ES256, true, ['sign', 'verify'])) as CryptoKeyPair;
    const made = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
    await env.DB.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?1, ?2)').bind(KEY, made).run();
    jwk = (await stored())!; // another request may have been first
  }
  return JSON.parse(jwk);
}

const publicPart = ({ x, y }: JsonWebKey) => bytesToB64url(concat(new Uint8Array([4]), fromB64url(x!), fromB64url(y!)));

// What a browser needs to subscribe.
export async function pushKey(env: Env): Promise<string> {
  return publicPart(await signingKey(env));
}

async function authorization(jwk: JsonWebKey, endpoint: string): Promise<string> {
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: CONTACT };
  const part = (x: Json) => bytesToB64url(utf8(JSON.stringify(x)));
  const signed = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const key = await crypto.subtle.importKey('jwk', jwk, ES256, false, ['sign']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(signed));
  return `vapid t=${signed}.${bytesToB64url(signature)}, k=${publicPart(jwk)}`;
}

// ---------------------------------------------------------------- encrypting

async function hkdf(secret: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, length: number) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

// RFC 8291, with everything in a single record. `ours` and `salt` are new for
// each message, and only given by the test.
export async function encrypt(
  text: string,
  device: Pick<Subscription, 'p256dh' | 'auth'>,
  ours?: CryptoKeyPair,
  salt = crypto.getRandomValues(new Uint8Array(16)),
): Promise<Uint8Array<ArrayBuffer>> {
  ours ??= (await crypto.subtle.generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair;
  const theirKey = fromB64url(device.p256dh);
  const ourKey = await publicBytes(ours.publicKey);
  const theirs = await crypto.subtle.importKey('raw', theirKey, P256, true, []);
  // The types call it `$public`, but the runtime goes by the standard.
  const agreement = { name: 'ECDH', public: theirs } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const shared = new Uint8Array(await crypto.subtle.deriveBits(agreement, ours.privateKey, 256));
  const secret = await hkdf(shared, fromB64url(device.auth), concat(utf8('WebPush: info\0'), theirKey, ourKey), 32);
  const [key, iv] = await Promise.all([
    hkdf(secret, salt, utf8('Content-Encoding: aes128gcm\0'), 16),
    hkdf(secret, salt, utf8('Content-Encoding: nonce\0'), 12),
  ]);
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  // The 2 marks the last record.
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, concat(utf8(text), new Uint8Array([2])));
  const recordSize = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, recordSize, new Uint8Array([ourKey.length]), ourKey, new Uint8Array(sealed));
}

// ------------------------------------------------------------------- sending

// Send a message to one device; returns the status. A device that's gone (the
// app was removed, or notifications turned off in the settings) is forgotten.
async function send(env: Env, device: Subscription, { id, title, body }: Message): Promise<number> {
  const tag = toHex(await sha256(id)).slice(0, 16);
  // Push services take 4 kB.
  const short = body.length > 300 ? `${body.slice(0, 300).toWellFormed()}…` : body;
  const res = await fetch(device.endpoint, {
    method: 'POST',
    headers: {
      authorization: await authorization(await signingKey(env), device.endpoint),
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: String(KEEP_S),
      'user-agent': USER_AGENT,
    },
    body: await encrypt(JSON.stringify({ title, body: short, tag }), device),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) console.log(`push: ${new URL(device.endpoint).host}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  if (res.status === 404 || res.status === 410) await forget(env, device.endpoint);
  return res.status;
}

async function forget(env: Env, endpoint: string): Promise<void> {
  await env.DB.prepare('DELETE FROM subscriptions WHERE endpoint = ?1').bind(endpoint).run();
}

export async function notify(env: Env, message: Message): Promise<void> {
  const { results } = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM subscriptions').all<Subscription>();
  await Promise.all(results.map((device) =>
    send(env, device, message).catch((e) => console.log(`push: ${(e as Error).message}`))));
}

// --------------------------------------------------------------- subscribing

function parseSubscription(x: Json | null): Subscription | null {
  try {
    const { endpoint, keys } = x!;
    const isKey = fromB64url(keys.p256dh).length === 65 && fromB64url(keys.auth).length === 16;
    return isKey && new URL(endpoint).protocol === 'https:' ? { endpoint, p256dh: keys.p256dh, auth: keys.auth } : null;
  } catch {
    return null;
  }
}

// POST and DELETE /review/push, with the browser's PushSubscription. The caller
// has checked who's asking. A new device gets a first notification right away, so
// that it's clear whether they arrive.
export async function changeSubscription(request: Request, env: Env): Promise<Response> {
  const device = parseSubscription(await request.json<Json>().catch(() => null));
  if (!device) return new Response('Not a push subscription', { status: 400 });
  if (request.method === 'DELETE') {
    await forget(env, device.endpoint);
    return new Response(null, { status: 204 });
  }
  const added = await env.DB.prepare('INSERT OR IGNORE INTO subscriptions (endpoint, p256dh, auth, at) VALUES (?1, ?2, ?3, ?4)')
    .bind(device.endpoint, device.p256dh, device.auth, Date.now()).run();
  if (added.meta.changes === 0) return new Response(null, { status: 204 });
  const hello = { id: 'hello', title: 'Notifications are on', body: 'New replies to your notes will show up here.' };
  const status = await send(env, device, hello).catch(() => 0);
  if (status >= 200 && status < 300) return new Response(null, { status: 204 });
  await forget(env, device.endpoint);
  return new Response(`The push service refused it (${status})`, { status: 502 });
}
