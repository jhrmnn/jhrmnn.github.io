import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordKey } from '../bluesky';
import { blueskyText, collectBluesky, htmlToText } from '../comments';
import worker from '../index';
import { bytesToB64 } from '../keys';
import type { Json } from '../types';
import { ALICE, ALICE_KEY, DID, KeyPair, World, cavageRequest, post, resetDb, rows, rsaKeyPair } from './helpers';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const TEAM = 'jan.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const REVIEW = 'https://ap.hrmnn.net/review';
const NOTE = post('2026-12-01-first', '<p>First', { title: 'First' });
const REPLY = `${ALICE}/statuses/1`;

let selfKeys: KeyPair;
let aliceKeys: KeyPair;
let accessKeys: KeyPair;
let world: World;

beforeAll(async () => {
  [selfKeys, aliceKeys, accessKeys] = await Promise.all([rsaKeyPair(), rsaKeyPair(), rsaKeyPair()]);
});

beforeEach(async () => {
  await resetDb();
  world = new World(selfKeys, aliceKeys);
  world.setPosts([NOTE]);
  world.env.ACCESS_TEAM_DOMAIN = TEAM;
  world.env.ACCESS_AUD = AUD;
  const jwk = (await crypto.subtle.exportKey('jwk', accessKeys.publicKey)) as JsonWebKey;
  world.remote.set(`https://${TEAM}/cdn-cgi/access/certs`, { status: 200, body: { keys: [{ ...jwk, kid: 'k1' }] } });
  world.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function call(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, world.env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const reply = (extra: Json = {}): Json => ({
  id: REPLY,
  type: 'Note',
  attributedTo: ALICE,
  inReplyTo: NOTE.note.id,
  url: 'https://remote.example/@alice/1',
  content: '<p><span class="h-card"><a href="https://ap.hrmnn.net/" class="u-url mention">@<span>janh</span></a></span> Nice &amp; short</p>',
  published: '2026-12-02T10:00:00Z',
  to: [PUBLIC],
  cc: [],
  ...extra,
});

let n = 0;
async function deliver(type: string, object: unknown): Promise<void> {
  const activity = { id: `${ALICE}#${type}/${n++}`, type, actor: ALICE, object };
  expect((await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, activity))).status).toBe(202);
}

const b64url = (data: string | ArrayBuffer) =>
  bytesToB64(typeof data === 'string' ? new TextEncoder().encode(data) : data)
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function accessToken(claims: Json = {}, key = accessKeys.privateKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: `https://${TEAM}`, aud: [AUD], exp: now + 60, nbf: now, ...claims };
  const signed = `${b64url(JSON.stringify({ alg: 'RS256', kid: 'k1' }))}.${b64url(JSON.stringify(body))}`;
  return `${signed}.${b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signed)))}`;
}

async function getReview(token?: string): Promise<Response> {
  token ??= await accessToken();
  return call(new Request(REVIEW, { headers: { 'cf-access-jwt-assertion': token } }));
}

async function decide(id: string, status: string, opts: { version?: number; origin?: string } = {}): Promise<Response> {
  const [row] = await rows<{ changed_at: number }>(`SELECT changed_at FROM comments WHERE id = '${id}'`);
  return call(new Request(REVIEW, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'cf-access-jwt-assertion': await accessToken(), origin: opts.origin ?? 'https://ap.hrmnn.net' },
    body: new URLSearchParams({ id, status, version: String(opts.version ?? row.changed_at) }),
  }));
}

async function shown(): Promise<Json[]> {
  const res = await call(new Request('https://ap.hrmnn.net/janh/comments/2026-12-01-first'));
  expect(res.headers.get('access-control-allow-origin')).toBe('*');
  return (await res.json<{ comments: Json[] }>()).comments;
}

const statuses = () => rows('SELECT id, status FROM comments ORDER BY id');

describe('replies from the Fediverse', () => {
  it('are shown once approved, and not before', async () => {
    await deliver('Create', reply());
    expect(await statuses()).toEqual([{ id: REPLY, status: 'pending' }]);
    expect(await shown()).toEqual([]);
    expect((await decide(REPLY, 'approved')).status).toBe(303);
    expect(await shown()).toEqual([{
      source: 'fediverse',
      name: 'Alice',
      handle: '@alice@remote.example',
      url: 'https://remote.example/@alice/1',
      text: 'Nice & short',
      published: '2026-12-02T10:00:00.000Z',
    }]);
  });

  it.each([
    ['a reply to a reply', { inReplyTo: REPLY }],
    ['a post that is no reply', { inReplyTo: null }],
    ['a private reply', { to: ['https://ap.hrmnn.net/janh/actor'] }],
    ['a reply by someone else', { attributedTo: 'https://remote.example/users/bob' }],
    ['a reply on another server', { id: 'https://elsewhere.example/1' }],
    ['a reply without text', { content: '<p><a href="https://ap.hrmnn.net/">@janh</a></p>' }],
  ])('ignores %s', async (_, extra) => {
    await deliver('Create', reply(extra));
    expect(await statuses()).toEqual([]);
  });

  it('only links the original on the author’s own server, over https', async () => {
    for (const url of ['javascript:alert(1)', 'https://evil.example/', 'http://remote.example/1']) {
      await resetDb();
      await deliver('Create', reply({ url }));
      expect(await rows('SELECT url FROM comments')).toEqual([{ url: REPLY }]);
    }
  });

  it('need approval again after an edit, unless they were rejected', async () => {
    await deliver('Create', reply());
    await decide(REPLY, 'approved');
    await deliver('Update', reply()); // nothing changed
    expect(await shown()).toHaveLength(1);
    await deliver('Update', reply({ content: '<p>Buy now' }));
    expect(await shown()).toEqual([]);
    expect(await statuses()).toEqual([{ id: REPLY, status: 'pending' }]);
    await decide(REPLY, 'rejected');
    await deliver('Update', reply({ content: '<p>Buy now!!' }));
    expect(await statuses()).toEqual([{ id: REPLY, status: 'rejected' }]);
  });

  it('go when deleted, made private, or with their account', async () => {
    await deliver('Create', reply());
    await deliver('Delete', { id: REPLY, type: 'Tombstone' });
    expect(await statuses()).toEqual([]);
    await deliver('Create', reply());
    await deliver('Update', reply({ to: [] }));
    expect(await statuses()).toEqual([]);
    await deliver('Create', reply());
    await deliver('Delete', ALICE);
    expect(await statuses()).toEqual([]);
  });

  it('cannot be deleted or changed by someone else', async () => {
    await deliver('Create', reply());
    await world.env.DB.prepare("UPDATE comments SET author = 'https://remote.example/users/bob'").run();
    await deliver('Delete', REPLY);
    await deliver('Update', reply({ content: 'Changed' }));
    expect(await rows('SELECT text FROM comments')).toEqual([{ text: 'Nice & short' }]);
  });
});

describe('text', () => {
  it('of a Fediverse reply keeps paragraphs and writes links out', () => {
    expect(htmlToText('<p>One<br>two</p><p>three</p>')).toBe('One\ntwo\n\nthree');
    expect(htmlToText('<ul><li>a</li><li>b</li></ul>')).toBe('- a\n- b');
    expect(htmlToText(
      '<a href="https://www.example.org/a/long/path"><span class="invisible">https://www.</span><span class="ellipsis">example.org/a/lo</span><span class="invisible">ng/path</span></a>',
    )).toBe('https://www.example.org/a/long/path');
    expect(htmlToText('<a href="https://evil.example/">https://bank.example</a>')).toBe('https://bank.example (https://evil.example/)');
    expect(htmlToText('<a href="javascript:alert(1)">x</a><script>y</script>')).toBe('x');
    expect(htmlToText('&lt;b&gt; &#39;q&#x27; &amp;lt;')).toBe("<b> 'q' &lt;");
  });

  it('of a Bluesky reply has whole links, counted in bytes', () => {
    const text = 'Žluťoučký example.org/lo... kůň';
    const byteStart = new TextEncoder().encode('Žluťoučký ').length;
    const facets = [{
      index: { byteStart, byteEnd: byteStart + 'example.org/lo...'.length },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.org/long' }],
    }];
    expect(blueskyText({ text, facets })).toBe('Žluťoučký https://example.org/long kůň');
    expect(blueskyText({ text: 'plain' })).toBe('plain');
  });
});

describe('replies from Bluesky', () => {
  const BOB = 'did:plc:bob';
  const REPLY_URI = `at://${BOB}/app.bsky.feed.post/r1`;
  let uri: string;

  const bskyReply = (id: string, parent: string, extra: Json = {}): Json => ({
    uri: id,
    author: { did: BOB, handle: 'bob.example', displayName: 'Bob', labels: [] },
    record: { text: 'Hi', createdAt: '2026-12-02T10:00:00Z', reply: { parent: { uri: parent } } },
    ...extra,
  });

  beforeEach(async () => {
    uri = `at://${DID}/app.bsky.feed.post/${await recordKey(NOTE.record)}`;
    world.appview.set(uri, { uri, author: { did: DID }, record: {} });
    world.appview.set(REPLY_URI, bskyReply(REPLY_URI, uri));
  });

  it('are collected by their own cron, without replies to replies', async () => {
    const nested = `at://${BOB}/app.bsky.feed.post/r2`;
    world.appview.set(nested, bskyReply(nested, REPLY_URI));
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: '30 * * * *' }), world.env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await statuses()).toEqual([{ id: REPLY_URI, status: 'pending' }]);
    await decide(REPLY_URI, 'approved');
    await collectBluesky(world.env); // approval survives the next run
    expect(await shown()).toEqual([{
      source: 'bluesky',
      name: 'Bob',
      handle: '@bob.example',
      url: `https://bsky.app/profile/${BOB}/post/r1`,
      text: 'Hi',
      published: '2026-12-02T10:00:00.000Z',
    }]);
  });

  it('are left out if the author hides from people who are not signed in', async () => {
    const author = { did: BOB, handle: 'bob.example', labels: [{ val: '!no-unauthenticated' }] };
    await collectBluesky(world.env);
    world.appview.set(REPLY_URI, bskyReply(REPLY_URI, uri, { author }));
    expect(await collectBluesky(world.env)).toEqual({ replies: 0, deleted: 1 });
    expect(await statuses()).toEqual([]);
  });

  it('go when deleted there, but not when merely left out of the thread', async () => {
    await collectBluesky(world.env);
    world.appview.set(REPLY_URI, bskyReply(REPLY_URI, uri, { hidden: true }));
    expect(await collectBluesky(world.env)).toEqual({ replies: 0, deleted: 0 });
    world.appview.delete(REPLY_URI);
    expect(await collectBluesky(world.env)).toEqual({ replies: 0, deleted: 1 });
  });
});

describe('reviewing', () => {
  beforeEach(() => deliver('Create', reply({ content: '<p>&lt;script&gt;alert(1)&lt;/script&gt;' })));

  it('shows the comments, escaped', async () => {
    const res = await getReview();
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('&lt;script&gt;alert(1)');
    expect(page).not.toContain('<script');
  });

  it('is closed without a valid sign-in', async () => {
    expect((await call(new Request(REVIEW))).status).toBe(403);
    expect((await getReview('garbage')).status).toBe(403);
    expect((await getReview(await accessToken({}, aliceKeys.privateKey))).status).toBe(403);
    expect((await getReview(await accessToken({ aud: ['other'] }))).status).toBe(403);
    expect((await getReview(await accessToken({ iss: 'https://evil.cloudflareaccess.com' }))).status).toBe(403);
    expect((await getReview(await accessToken({ exp: 1 }))).status).toBe(403);
    delete world.env.ACCESS_AUD;
    expect((await getReview()).status).toBe(403);
  });

  it('refuses a form sent from another site', async () => {
    expect((await decide(REPLY, 'approved', { origin: 'https://evil.example' })).status).toBe(403);
    expect(await shown()).toEqual([]);
  });

  it('does not approve a version that was edited in the meantime', async () => {
    await decide(REPLY, 'approved', { version: 1 });
    expect(await statuses()).toEqual([{ id: REPLY, status: 'pending' }]);
  });

  it('has a feed of what is waiting, at a secret address', async () => {
    const [feedUrl] = (await (await getReview()).text()).match(/https:\/\/ap\.hrmnn\.net\/pending\/\w+\.xml/)!;
    const xml = await (await call(new Request(feedUrl))).text();
    expect(xml).toContain('Alice (@alice@remote.example) on 2026-12-01-first');
    expect((await call(new Request(`https://ap.hrmnn.net/pending/${'0'.repeat(64)}.xml`))).status).toBe(404);
    await decide(REPLY, 'rejected');
    expect(await (await call(new Request(feedUrl))).text()).not.toContain('<item>');
  });
});
