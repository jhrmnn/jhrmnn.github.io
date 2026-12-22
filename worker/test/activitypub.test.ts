import { createExecutionContext, env as testEnv, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliverDue } from '../delivery';
import { verifyGitHubSignature } from '../github';
import worker from '../index';
import { sync } from '../sync';
import { ACTOR_PATH, type Json } from '../types';
import {
  ALICE,
  ALICE_INBOX,
  ALICE_KEY,
  KeyPair,
  REMOTE_SHARED_INBOX,
  SELF,
  WEBHOOK_SECRET,
  World,
  cavageRequest,
  post,
  resetDb,
  rfc9421Request,
  rows,
  rsaKeyPair,
  selfActor,
  verifyOutbound,
} from './helpers';

let selfKeys: KeyPair;
let aliceKeys: KeyPair;
let malloryKeys: KeyPair;
let world: World;

beforeAll(async () => {
  [selfKeys, aliceKeys, malloryKeys] = await Promise.all([rsaKeyPair(), rsaKeyPair(), rsaKeyPair()]);
});

beforeEach(async () => {
  await resetDb();
  world = new World(selfKeys, aliceKeys);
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

const follow = (extra: Json = {}): Json => ({
  '@context': 'https://www.w3.org/ns/activitystreams',
  id: `${ALICE}#follows/${crypto.randomUUID()}`,
  type: 'Follow',
  actor: ALICE,
  object: SELF,
  ...extra,
});

async function addFollower(actor: string, inbox: string): Promise<void> {
  await world.env.DB.prepare('INSERT INTO followers (actor, inbox, since) VALUES (?1, ?2, 0)').bind(actor, inbox).run();
}

describe('inbox', () => {
  it('accepts a draft-cavage signed Follow, stores the follower and sends a signed Accept', async () => {
    const activity = follow();
    const res = await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, activity));
    expect(res.status).toBe(202);
    expect(await rows('SELECT actor, inbox FROM followers')).toEqual([{ actor: ALICE, inbox: REMOTE_SHARED_INBOX }]);

    const accepts = world.sent.filter((s) => s.body.type === 'Accept');
    expect(accepts).toHaveLength(1);
    expect(accepts[0].url).toBe(ALICE_INBOX);
    expect(accepts[0].body.actor).toBe(SELF);
    expect(accepts[0].body.object.id).toBe(activity.id);
    expect(await verifyOutbound(accepts[0], selfKeys.publicKey)).toBe(true);
    expect(await rows('SELECT * FROM deliveries')).toEqual([]);
  });

  it('accepts an RFC 9421 signed Follow', async () => {
    const res = await call(await rfc9421Request(aliceKeys.privateKey, ALICE_KEY, follow()));
    expect(res.status).toBe(202);
    expect(await rows('SELECT actor FROM followers')).toEqual([{ actor: ALICE }]);
  });

  it('ignores an activity it has already seen', async () => {
    const activity = follow();
    await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, activity));
    const res = await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, activity));
    expect(res.status).toBe(202);
    expect(world.sent.filter((s) => s.body.type === 'Accept')).toHaveLength(1);
  });

  it('rejects a body that does not match its digest', async () => {
    const res = await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, follow(), { tamper: true }));
    expect(res.status).toBe(401);
    expect(await rows('SELECT * FROM followers')).toEqual([]);
  });

  it('rejects a signature that does not cover the digest', async () => {
    const req = await cavageRequest(aliceKeys.privateKey, ALICE_KEY, follow(), {
      headers: ['(request-target)', 'host', 'date'],
    });
    expect((await call(req)).status).toBe(401);
  });

  it('rejects stale signatures', async () => {
    const old = new Date(Date.now() - 13 * 60 * 60 * 1000);
    expect((await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, follow(), { date: old }))).status).toBe(401);
    const created = Math.floor(old.getTime() / 1000);
    expect((await call(await rfc9421Request(aliceKeys.privateKey, ALICE_KEY, follow(), { created }))).status).toBe(401);
  });

  it('rejects a signature made with a key the actor does not publish', async () => {
    const res = await call(await cavageRequest(malloryKeys.privateKey, ALICE_KEY, follow()));
    expect(res.status).toBe(401);
  });

  it('rejects an activity whose actor is not the signer', async () => {
    const res = await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, follow({ actor: 'https://remote.example/users/bob' })));
    expect(res.status).toBe(401);
  });

  it('ignores a Follow of someone else', async () => {
    const res = await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, follow({ object: 'https://elsewhere.example/u' })));
    expect(res.status).toBe(202);
    expect(await rows('SELECT * FROM followers')).toEqual([]);
  });

  it('removes the follower on Undo', async () => {
    const activity = follow();
    await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, activity));
    const undo = { id: `${ALICE}#undo/1`, type: 'Undo', actor: ALICE, object: activity };
    expect((await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, undo))).status).toBe(202);
    expect(await rows('SELECT * FROM followers')).toEqual([]);
  });

  it('removes a deleted account whose server confirms it is gone', async () => {
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    world.remote.set(ALICE, { status: 410 });
    const del = { id: `${ALICE}#delete`, type: 'Delete', actor: ALICE, object: ALICE };
    expect((await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, del))).status).toBe(202);
    expect(await rows('SELECT * FROM followers')).toEqual([]);
  });

  it('keeps the follower when an unverifiable Delete names a live account', async () => {
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    const del = { id: `${ALICE}#delete`, type: 'Delete', actor: ALICE, object: ALICE };
    const res = await call(await cavageRequest(malloryKeys.privateKey, 'https://evil.example/gone#key', del));
    expect(res.status).toBe(401);
    expect(await rows('SELECT actor FROM followers')).toEqual([{ actor: ALICE }]);
  });
});

describe('sync', () => {
  const post1 = post('2026-12-01-first', '<p>First');
  const post2 = post('2026-12-02-second', '<p>Second', { title: 'Second' });

  beforeEach(async () => {
    world.setPosts([post1]);
    expect(await sync(world.env)).toEqual({ baseline: 2, create: 0, update: 0, delete: 0 });
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await addFollower('https://remote.example/users/bob', REMOTE_SHARED_INBOX);
    await addFollower('https://other.example/users/carol', 'https://other.example/inbox');
  });

  it('announces nothing on the first run', async () => {
    expect(await rows('SELECT * FROM deliveries')).toEqual([]);
  });

  it('sends a new post as a Create, once per server, signed', async () => {
    world.setPosts([post2, post1]);
    expect(await sync(world.env)).toEqual({ create: 1, update: 0, delete: 0 });
    expect(await deliverDue(world.env)).toEqual({ sent: 2, retrying: 0, dropped: 0 });
    expect(world.sent.map((s) => s.url).sort()).toEqual(['https://other.example/inbox', REMOTE_SHARED_INBOX]);
    for (const s of world.sent) {
      expect(s.body).toMatchObject({ type: 'Create', id: `${post2.note.id}#create`, actor: SELF, object: post2.note });
      expect(await verifyOutbound(s, selfKeys.publicKey)).toBe(true);
    }
  });

  it('is idempotent', async () => {
    world.setPosts([post2, post1]);
    await sync(world.env);
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    expect(await rows('SELECT count(*) AS n FROM deliveries')).toEqual([{ n: 2 }]);
  });

  it('sends an edit as an Update whose id names the version', async () => {
    world.setPosts([post('2026-12-01-first', '<p>First, edited', { updated: '2026-12-03T10:00:00+01:00' })]);
    expect(await sync(world.env)).toEqual({ create: 0, update: 1, delete: 0 });
    world.setPosts([post('2026-12-01-first', '<p>First, edited again', { updated: '2026-12-04T10:00:00+01:00' })]);
    expect(await sync(world.env)).toEqual({ create: 0, update: 1, delete: 0 });
    await deliverDue(world.env);
    const ids = [...new Set(world.sent.map((s) => s.body.id))];
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(new RegExp(`^${post1.note.id}#update-[0-9a-f]{16}$`));
    expect(world.sent.every((s) => s.body.type === 'Update')).toBe(true);
    expect(world.sent.at(-1)!.body.object).toMatchObject({ id: post1.note.id, content: '<p>First, edited again' });
  });

  it('sends a removed post as a Delete, once', async () => {
    world.setPosts([]);
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 1 });
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    await deliverDue(world.env);
    // The Note's files are gone with the post; the Delete still names it.
    expect(world.sent[0].body).toMatchObject({ type: 'Delete', object: { id: post1.note.id, type: 'Tombstone' } });
  });

  it('waits for a Note that is not deployed yet, without losing the post', async () => {
    world.setPosts([post2, post1]);
    world.site.delete(new URL(post2.note.id).pathname);
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    world.setPosts([post2, post1]);
    expect(await sync(world.env)).toEqual({ create: 1, update: 0, delete: 0 });
  });

  it('sends a profile change as an Update of the actor', async () => {
    world.site.set(ACTOR_PATH, selfActor(selfKeys.publicPem, { summary: '<p>New bio' }));
    expect(await sync(world.env)).toEqual({ create: 0, update: 1, delete: 0 });
    await deliverDue(world.env);
    expect(world.sent[0].body).toMatchObject({ type: 'Update', object: { id: SELF, type: 'Person' } });
  });
});

describe('delivery', () => {
  beforeEach(async () => {
    world.setPosts([]);
    await sync(world.env);
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    world.setPosts([post('2026-12-05-new', '<p>New')]);
    await sync(world.env);
  });

  it('retries a failed delivery later, then sends it', async () => {
    world.inboxStatus = () => 503;
    expect(await deliverDue(world.env)).toEqual({ sent: 0, retrying: 1, dropped: 0 });
    const [row] = await rows<{ attempts: number; next_at: number }>('SELECT attempts, next_at FROM deliveries');
    expect(row.attempts).toBe(1);
    expect(row.next_at).toBeGreaterThan(Date.now());
    // Not due yet: nothing happens.
    expect(await deliverDue(world.env)).toEqual({ sent: 0, retrying: 0, dropped: 0 });

    await world.env.DB.prepare('UPDATE deliveries SET next_at = 0').run();
    world.inboxStatus = () => 202;
    expect(await deliverDue(world.env)).toEqual({ sent: 1, retrying: 0, dropped: 0 });
    expect(await rows('SELECT * FROM deliveries')).toEqual([]);
  });

  it('drops a gone inbox and its followers', async () => {
    world.inboxStatus = () => 410;
    expect(await deliverDue(world.env)).toEqual({ sent: 0, retrying: 0, dropped: 1 });
    expect(await rows('SELECT * FROM followers')).toEqual([]);
  });

  it('drops a delivery the receiver rejects for good', async () => {
    world.inboxStatus = () => 400;
    expect(await deliverDue(world.env)).toEqual({ sent: 0, retrying: 0, dropped: 1 });
    expect(await rows('SELECT actor FROM followers')).toEqual([{ actor: ALICE }]);
  });

  it('sends each delivery once when runs overlap', async () => {
    const [a, b] = await Promise.all([deliverDue(world.env), deliverDue(world.env)]);
    expect(a.sent + b.sent).toBe(1);
    expect(world.sent).toHaveLength(1);
  });
});

describe('retiring the old account (migration 0002)', () => {
  const OLD = 'https://ap.hrmnn.net/actor';

  it('sends its Delete, signed as the old actor, and starts the new one afresh', async () => {
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await addFollower('https://remote.example/users/bob', REMOTE_SHARED_INBOX);
    await world.env.DB.batch([
      world.env.DB.prepare(`INSERT INTO published VALUES ('activitypub', ?1, ?1, 'x', 0, 0)`).bind(OLD),
      world.env.DB.prepare(`INSERT INTO meta VALUES ('baseline:activitypub', 'x')`),
    ]);
    const migration = testEnv.TEST_MIGRATIONS.find((m) => m.name.startsWith('0002'))!;
    for (const q of migration.queries) await world.env.DB.prepare(q).run();

    world.setPosts([post('2026-12-01-first', '<p>First')]);
    expect(await sync(world.env)).toEqual({ baseline: 2, create: 0, update: 0, delete: 0 });
    expect(await deliverDue(world.env)).toEqual({ sent: 1, retrying: 0, dropped: 0 });
    expect(world.sent[0].url).toBe(REMOTE_SHARED_INBOX);
    expect(world.sent[0].body).toMatchObject({ type: 'Delete', actor: OLD, object: OLD });
    expect(world.sent[0].headers.get('signature')).toContain(`keyId="${OLD}#main-key"`);
    expect(await verifyOutbound(world.sent[0], selfKeys.publicKey)).toBe(true);
    expect(await rows('SELECT * FROM followers')).toEqual([]);
  });
});

describe('GitHub webhook', () => {
  async function hook(event: string, payload: Json, secret = WEBHOOK_SECRET): Promise<Response> {
    const body = JSON.stringify(payload);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
    const hex = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
    return call(new Request('https://ap.hrmnn.net/hooks/github', {
      method: 'POST',
      headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${hex}` },
      body,
    }));
  }
  const deployed = (environment = 'production', state = 'success') => ({
    deployment_status: { state },
    deployment: { environment },
  });

  it('rejects a bad signature', async () => {
    expect((await hook('ping', {}, 'wrong')).status).toBe(401);
    expect(await verifyGitHubSignature(WEBHOOK_SECRET, '{}', 'sha256=zz')).toBe(false);
  });

  it('answers ping', async () => {
    expect((await hook('ping', { zen: 'x' })).status).toBe(200);
  });

  it('syncs and delivers when production is deployed', async () => {
    world.setPosts([]);
    await sync(world.env);
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    world.setPosts([post('2026-12-06-hooked', '<p>Hooked')]);

    expect((await hook('deployment_status', deployed('preview'))).status).toBe(204);
    expect((await hook('deployment_status', deployed('production', 'in_progress'))).status).toBe(204);
    expect(world.sent).toHaveLength(0);

    expect((await hook('deployment_status', deployed())).status).toBe(202);
    expect(world.sent.map((s) => s.body.type)).toEqual(['Create']);
  });
});

describe('followers collection', () => {
  it('publishes the count only', async () => {
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    const res = await call(new Request('https://ap.hrmnn.net/janh/followers'));
    expect(res.headers.get('content-type')).toBe('application/activity+json');
    const body = await res.json<Json>();
    expect(body).toMatchObject({ type: 'OrderedCollection', totalItems: 1 });
    expect(body.orderedItems).toBeUndefined();
  });
});
