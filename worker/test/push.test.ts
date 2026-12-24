import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import { bytesToB64url, fromB64url } from '../keys';
import { encrypt } from '../push';
import type { Json } from '../types';
import { ALICE, ALICE_KEY, KeyPair, SELF, World, accessToken, cavageRequest, letIn, post, resetDb, rows, rsaKeyPair } from './helpers';

const PUSH = 'https://ap.hrmnn.net/review/push';
const DEVICE = 'https://web.push.example/device-1';
const NOTE = post('2026-12-01-first', '<p>First', { title: 'First' });
const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;
const utf8 = (s: string) => new TextEncoder().encode(s);

let selfKeys: KeyPair;
let aliceKeys: KeyPair;
let accessKeys: KeyPair;
let world: World;
let device: CryptoKeyPair;
let subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
let pushed: { url: string; headers: Headers; message: Json }[];
let pushStatus: number;

beforeAll(async () => {
  [selfKeys, aliceKeys, accessKeys] = await Promise.all([rsaKeyPair(), rsaKeyPair(), rsaKeyPair()]);
  device = (await crypto.subtle.generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair;
  const p256dh = bytesToB64url((await crypto.subtle.exportKey('raw', device.publicKey)) as ArrayBuffer);
  subscription = { endpoint: DEVICE, keys: { p256dh, auth: bytesToB64url(crypto.getRandomValues(new Uint8Array(16))) } };
});

beforeEach(async () => {
  await resetDb();
  world = new World(selfKeys, aliceKeys);
  world.setPosts([NOTE]);
  await letIn(world, accessKeys);
  world.install();
  pushed = [];
  pushStatus = 201;
  const others = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init as RequestInit);
    if (!req.url.startsWith('https://web.push.example/')) return others(input, init);
    pushed.push({ url: req.url, headers: req.headers, message: await decrypt(await req.arrayBuffer()) });
    return new Response(null, { status: pushStatus });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// What the device does with a message (RFC 8291, section 3.4).
async function decrypt(data: ArrayBuffer): Promise<Json> {
  const bytes = new Uint8Array(data);
  const [salt, sender, sealed] = [bytes.slice(0, 16), bytes.slice(21, 86), bytes.slice(86)];
  const hkdf = async (secret: BufferSource, salt: BufferSource, info: BufferSource, bits: number) =>
    crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info },
      await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']), bits);
  const theirs = await crypto.subtle.importKey('raw', sender, P256, true, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs } as never, device.privateKey, 256);
  const info = new Uint8Array([...utf8('WebPush: info\0'), ...fromB64url(subscription.keys.p256dh), ...sender]);
  const secret = await hkdf(shared, fromB64url(subscription.keys.auth), info, 256);
  const key = await crypto.subtle.importKey('raw', await hkdf(secret, salt, utf8('Content-Encoding: aes128gcm\0'), 128), 'AES-GCM', false, ['decrypt']);
  const iv = await hkdf(secret, salt, utf8('Content-Encoding: nonce\0'), 96);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed));
  expect(plain.at(-1)).toBe(2);
  return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
}

async function call(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, world.env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function change(method: string, body: Json = subscription, headers: Record<string, string> = {}): Promise<Response> {
  return call(new Request(PUSH, {
    method,
    headers: { 'cf-access-jwt-assertion': await accessToken(accessKeys), origin: 'https://ap.hrmnn.net', ...headers },
    body: JSON.stringify(body),
  }));
}

let n = 0;
async function reply(type: string, content: string, extra: Json = {}): Promise<void> {
  const object = {
    id: `${ALICE}/statuses/1`,
    type: 'Note',
    attributedTo: ALICE,
    inReplyTo: NOTE.note.id,
    content,
    published: '2026-12-02T10:00:00Z',
    to: ['https://www.w3.org/ns/activitystreams#Public'],
    ...extra,
  };
  const activity = { id: `${ALICE}#push/${n++}`, type, actor: ALICE, object };
  expect((await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, activity))).status).toBe(202);
}

it('encrypts as in the example of RFC 8291', async () => {
  const [x, y] = ['BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8']
    .flatMap((k) => [fromB64url(k).slice(1, 33), fromB64url(k).slice(33)]).map(bytesToB64url);
  const jwk = { kty: 'EC', crv: 'P-256', x, y };
  const ours = {
    publicKey: await crypto.subtle.importKey('jwk', jwk, P256, true, []),
    privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' }, P256, true, ['deriveBits']),
  };
  const sealed = await encrypt('When I grow up, I want to be a watermelon', {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }, ours, fromB64url('DGv6ra1nlYgDCS1FRnbzlw'));
  expect(bytesToB64url(sealed)).toBe(
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  );
});

describe('notifications', () => {
  it('start with one that says they are on, signed with the key the page gives out', async () => {
    expect((await change('POST')).status).toBe(204);
    expect(pushed.map((p) => [p.url, p.message.title])).toEqual([[DEVICE, 'Notifications are on']]);

    const page = await call(new Request('https://ap.hrmnn.net/review', { headers: { 'cf-access-jwt-assertion': await accessToken(accessKeys) } }));
    const key = (await page.text()).match(/data-key="([\w-]+)"/)![1];
    const [, head, claims, signature, k] = pushed[0].headers.get('authorization')!.match(/^vapid t=(.+)\.(.+)\.(.+), k=(.+)$/)!;
    expect(k).toBe(key);
    const signer = await crypto.subtle.importKey('raw', fromB64url(key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, signer, fromB64url(signature), utf8(`${head}.${claims}`))).toBe(true);
    const { aud, exp, sub } = JSON.parse(new TextDecoder().decode(fromB64url(claims)));
    expect({ aud, sub }).toEqual({ aud: 'https://web.push.example', sub: 'https://hrmnn.net' });
    expect(exp - Date.now() / 1000).toBeLessThan(24 * 60 * 60);

    // Opening the page again just confirms the device.
    expect((await change('POST')).status).toBe(204);
    expect(pushed).toHaveLength(1);
  });

  it('come for new and edited posts that are for us, but not for others', async () => {
    await change('POST');
    pushed = [];
    await reply('Create', '<p>Nice');
    await reply('Update', '<p>Nice');
    await reply('Update', '<p>Nicer');
    await reply('Create', '<p>Elsewhere', { id: `${ALICE}/statuses/3`, inReplyTo: null });
    await reply('Create', '<p>Psst', { id: `${ALICE}/statuses/2`, inReplyTo: null, to: [SELF] });
    await reply('Update', '<p>Pssst', { id: `${ALICE}/statuses/2`, inReplyTo: null, to: [SELF] });
    expect(pushed.map((p) => [p.message.title, p.message.body])).toEqual([
      ['Alice (@alice@remote.example)', 'public · replies to First\nNice'],
      ['Alice (@alice@remote.example)', 'Edited: public · replies to First\nNicer'],
      ['Alice (@alice@remote.example)', 'only you\nPsst'],
      ['Alice (@alice@remote.example)', 'Edited: only you\nPssst'],
    ]);
    expect(pushed[1].message.tag).toBe(pushed[0].message.tag);
  });

  it('shorten a long reply', async () => {
    await change('POST');
    await reply('Create', `<p>${'🦀'.repeat(5000)}`);
    expect(pushed[1].message.body).toMatch(/^public · replies to First\n(🦀){130,150}\ufffd?…$/u);
  });

  it('stop when turned off, or when the device is gone', async () => {
    await change('POST');
    expect((await change('DELETE')).status).toBe(204);
    await reply('Create', '<p>One');
    expect(pushed).toHaveLength(1);

    await change('POST');
    pushStatus = 500;
    await reply('Update', '<p>Two');
    expect(await rows('SELECT endpoint FROM subscriptions')).toHaveLength(1);
    pushStatus = 410;
    await reply('Update', '<p>Three');
    expect(await rows('SELECT endpoint FROM subscriptions')).toEqual([]);
  });

  it('are not on if the first one is refused', async () => {
    pushStatus = 403;
    const res = await change('POST');
    expect([res.status, await res.text()]).toEqual([502, 'The push service refused it (403)']);
    expect(await rows('SELECT endpoint FROM subscriptions')).toEqual([]);
  });

  it('can only be turned on by us, from our page, for a real subscription', async () => {
    expect((await change('POST', subscription, { 'cf-access-jwt-assertion': '' })).status).toBe(403);
    expect((await change('POST', subscription, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await change('PUT')).status).toBe(405);
    for (const bad of [null, {}, { ...subscription, endpoint: 'http://web.push.example/1' }, { ...subscription, keys: { p256dh: 'AA', auth: 'AA' } }]) {
      expect((await change('POST', bad as Json)).status).toBe(400);
    }
    expect(pushed).toEqual([]);
    expect(await rows('SELECT endpoint FROM subscriptions')).toEqual([]);
  });
});
