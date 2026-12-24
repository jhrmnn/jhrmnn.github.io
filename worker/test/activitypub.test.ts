import { createExecutionContext, env as testEnv, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliverDue } from '../delivery';
import { AUDIENCE, ISSUER } from '../github';
import worker from '../index';
import { sync } from '../sync';
import { ACTOR_PATH, type Json } from '../types';
import {
  ALICE,
  ALICE_INBOX,
  ALICE_KEY,
  CI_RUN,
  KeyPair,
  REMOTE_SHARED_INBOX,
  SELF,
  World,
  cavageRequest,
  post,
  resetDb,
  rfc9421Request,
  rows,
  rsaKeyPair,
  selfActor,
  signToken,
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
    // Two servers that are up to date with one post.
    world.setPosts([post1]);
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await addFollower('https://remote.example/users/bob', REMOTE_SHARED_INBOX);
    await addFollower('https://other.example/users/carol', 'https://other.example/inbox');
    expect(await sync(world.env)).toEqual({ create: 1, update: 1, delete: 0 });
    expect(await deliverDue(world.env)).toEqual({ sent: 4, retrying: 0, dropped: 0 });
    world.sent = [];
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

  it('replaces the Note of a post with a new version', async () => {
    const v2 = post('2026-12-01-first', '<p>First', { version: 2 });
    expect(v2.note.id).toBe(`${post1.note.id}-v2`);
    world.setPosts([v2]);
    expect(await sync(world.env)).toEqual({ create: 1, update: 0, delete: 1 });
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    await deliverDue(world.env);
    const got = world.sent.filter((s) => s.url === REMOTE_SHARED_INBOX).map((s) => [s.body.type, s.body.object.id]);
    expect(got).toEqual([['Delete', post1.note.id], ['Create', v2.note.id]]);
  });

  it('sends a profile change as an Update of the actor', async () => {
    world.site.set(ACTOR_PATH, selfActor(selfKeys.publicPem, { summary: '<p>New bio' }));
    expect(await sync(world.env)).toEqual({ create: 0, update: 1, delete: 0 });
    await deliverDue(world.env);
    expect(world.sent[0].body).toMatchObject({ type: 'Update', object: { id: SELF, type: 'Person' } });
  });

  it('sends the profile again when the pinned posts change', async () => {
    const featured = 'https://ap.hrmnn.net/janh/featured';
    world.site.set(ACTOR_PATH, selfActor(selfKeys.publicPem, { featured }));
    world.site.set('/janh/featured', { orderedItems: [] });
    expect(await sync(world.env)).toEqual({ create: 0, update: 1, delete: 0 });
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    world.site.set('/janh/featured', { orderedItems: [post1.note.id] });
    expect(await sync(world.env)).toEqual({ create: 0, update: 1, delete: 0 });
  });

  it('deletes nothing when the feed is broken', async () => {
    world.site.set('/feed.json', { version: 'x' });
    await expect(sync(world.env)).rejects.toThrow('not deployed');
    expect(await rows('SELECT * FROM deliveries')).toEqual([]);
  });
});

describe("a new follower's server", () => {
  const DAVE = 'https://new.example/users/dave';
  const NEW_INBOX = 'https://new.example/inbox';
  const plain = post('2026-12-01-plain', '<p>Plain', { published: '2024-12-30T21:55:35+01:00' });
  const edited = post('2026-12-02-edited', '<p>Edited', { updated: '2026-12-03T10:00:00+01:00' });
  const removed = post('2026-12-03-removed', '<p>Removed');
  const sentTo = (inbox: string) =>
    world.sent.filter((s) => s.url === inbox).map((s) => `${s.body.type} ${s.body.object.id}`).sort();
  const everything = [
    `Create ${plain.note.id}`,
    `Create ${edited.note.id}`,
    `Delete ${removed.note.id}`,
    `Update ${SELF}`,
    `Update ${edited.note.id}`,
  ];

  beforeEach(async () => {
    // A history with one server following along: a post came and went.
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    world.setPosts([removed, edited, plain]);
    await sync(world.env);
    world.setPosts([edited, plain]);
    await sync(world.env);
    await deliverDue(world.env);
    world.sent = [];
  });

  it('gets everything, with the original dates, and the others get nothing', async () => {
    await addFollower(DAVE, NEW_INBOX);
    await sync(world.env);
    await deliverDue(world.env);
    expect(sentTo(NEW_INBOX)).toEqual(everything);
    expect(sentTo(REMOTE_SHARED_INBOX)).toEqual([]);
    const create = world.sent.find((s) => s.body.id === `${plain.note.id}#create`)!.body;
    expect(create).toMatchObject({ published: plain.note.published, object: plain.note });
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
  });

  it('gets the posts one at a time, oldest first, and the profile last', async () => {
    world.setPosts([
      post('c', '<p>C', { published: '2026-03-01T00:00:00+01:00' }),
      post('a', '<p>A', { published: '2024-01-01T00:00:00+01:00' }),
      post('b', '<p>B', { published: '2025-02-01T00:00:00+01:00', updated: '2025-02-02T00:00:00+01:00' }),
    ]);
    await world.env.DB.prepare('DELETE FROM followers').run();
    await addFollower(DAVE, NEW_INBOX);
    await sync(world.env);
    await deliverDue(world.env);
    const got = world.sent.map((s) => `${s.body.type} ${s.body.object.id.split('/').pop()}`);
    expect(got.filter((g) => !g.startsWith('Delete'))).toEqual(['Create a', 'Create b', 'Update b', 'Create c', 'Update actor']);
    expect(got.slice(0, 3).every((g) => g.startsWith('Delete'))).toBe(true);
  });

  it('gets nothing more when another one there follows', async () => {
    await addFollower('https://remote.example/users/bob', REMOTE_SHARED_INBOX);
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
  });

  it('gets everything again when followed anew after the last one there left', async () => {
    await world.env.DB.prepare('DELETE FROM followers').run();
    await sync(world.env);
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await sync(world.env);
    await deliverDue(world.env);
    expect(sentTo(REMOTE_SHARED_INBOX)).toEqual(everything);
  });

  it('is sent nothing before the follow is through', async () => {
    world.inboxStatus = () => 503;
    await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, follow()));
    await world.env.DB.prepare('DELETE FROM sent').run();
    // Alice followed just now.
    await world.env.DB.prepare('UPDATE followers SET since = ?1').bind(Date.now()).run();
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    // A while ago, but her server hasn't got our Accept.
    await world.env.DB.prepare('UPDATE followers SET since = 0').run();
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    // It has.
    await world.env.DB.prepare('DELETE FROM deliveries').run();
    expect(await sync(world.env)).toEqual({ create: 2, update: 2, delete: 1 });
  });

  it('gets the current text even if the Create is still stored from before', async () => {
    const now = post('2026-12-01-plain', '<p>Plain, reworded', { published: plain.record.date_published });
    world.setPosts([edited, now]);
    await addFollower(DAVE, NEW_INBOX);
    await sync(world.env);
    await deliverDue(world.env);
    const create = world.sent.find((s) => s.url === NEW_INBOX && s.body.id === `${plain.note.id}#create`)!.body;
    expect(create.object.content).toBe('<p>Plain, reworded');
  });
});

describe('a server followed since before the `sent` table (migration 0003)', () => {
  it('gets the posts that were never announced', async () => {
    const old = post('2024-12-30-old', '<p>Old');
    world.setPosts([old]);
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await world.env.DB.prepare(`INSERT INTO published VALUES ('activitypub', ?1, 'x', 0, 0)`)
      .bind(old.note.id).run();
    expect(await sync(world.env)).toEqual({ create: 1, update: 1, delete: 0 });
  });
});

describe('delivery', () => {
  beforeEach(async () => {
    world.setPosts([]);
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await sync(world.env);
    await deliverDue(world.env);
    world.sent = [];
    world.setPosts([post('2026-12-05-new', '<p>New')]);
    await sync(world.env);
  });

  it('sends up to a batch, over several chunks', async () => {
    world.setPosts(Array.from({ length: 25 }, (_, i) => post(`2026-12-06-n${i}`, `<p>${i}`)));
    await sync(world.env); // 25 new ones, and the one before is created and deleted
    world.env.DELIVERY_BATCH = '22';
    expect(await deliverDue(world.env)).toEqual({ sent: 22, retrying: 0, dropped: 0 });
    expect(await deliverDue(world.env)).toEqual({ sent: 5, retrying: 0, dropped: 0 });
    expect(new Set(world.sent.map((s) => s.body.id)).size).toBe(27);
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

  it('pauses after a new post, and leaves what does not fit to the next run', async () => {
    world.setPosts(['a', 'b', 'c'].map((s, i) => post(s, `<p>${s}`, { published: `2026-12-0${i + 1}T10:00:00+01:00` })));
    await sync(world.env); // these, and the post before is created and deleted
    const times: number[] = [];
    world.inboxStatus = () => (times.push(Date.now()), 202);
    world.env.CREATE_GAP_MS = '200';
    expect(await deliverDue(world.env, 300)).toEqual({ sent: 3, retrying: 0, dropped: 0 });
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(195);
    expect(await rows('SELECT attempts FROM deliveries')).toEqual([{ attempts: 0 }, { attempts: 0 }]);
    expect(await deliverDue(world.env)).toEqual({ sent: 2, retrying: 0, dropped: 0 });
    expect(times[4] - times[3]).toBeGreaterThanOrEqual(195);
    expect(world.sent.slice(2).map((s) => s.body.object.id.slice(-1))).toEqual(['a', 'b', 'c']);
  });

  it('does not try an unreachable server again for every delivery', async () => {
    world.setPosts([post('a', '<p>a'), post('b', '<p>b')]);
    await sync(world.env);
    let tries = 0;
    world.inboxStatus = () => {
      tries++;
      throw new Error('timed out');
    };
    expect(await deliverDue(world.env)).toEqual({ sent: 0, retrying: 4, dropped: 0 });
    expect(tries).toBe(1);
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

  it('sends its Delete, signed as the old actor, and forgets its state', async () => {
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await addFollower('https://remote.example/users/bob', REMOTE_SHARED_INBOX);
    await world.env.DB.batch([
      world.env.DB.prepare(`INSERT INTO published VALUES ('activitypub', ?1, 'x', 0, 0)`).bind(OLD),
      world.env.DB.prepare(`INSERT INTO meta VALUES ('baseline:activitypub', 'x')`),
    ]);
    const migration = testEnv.TEST_MIGRATIONS.find((m) => m.name.startsWith('0002'))!;
    for (const q of migration.queries) await world.env.DB.prepare(q).run();

    world.setPosts([post('2026-12-01-first', '<p>First')]);
    expect(await sync(world.env)).toEqual({ create: 0, update: 0, delete: 0 });
    expect(await deliverDue(world.env)).toEqual({ sent: 1, retrying: 0, dropped: 0 });
    expect(world.sent[0].url).toBe(REMOTE_SHARED_INBOX);
    expect(world.sent[0].body).toMatchObject({ type: 'Delete', actor: OLD, object: OLD });
    expect(world.sent[0].headers.get('signature')).toContain(`keyId="${OLD}#main-key"`);
    expect(await verifyOutbound(world.sent[0], selfKeys.publicKey)).toBe(true);
    expect(await rows('SELECT * FROM followers')).toEqual([]);
  });
});

describe('when CI has deployed', () => {
  const claims = {
    iss: ISSUER,
    aud: AUDIENCE,
    repository: 'jhrmnn/jhrmnn.github.io',
    ref: 'refs/heads/main',
    run_id: CI_RUN,
  };
  const announce = (token?: string) => call(new Request('https://ap.hrmnn.net/hooks/deployed', {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }));

  beforeEach(async () => {
    world.setPosts([]);
    await addFollower(ALICE, REMOTE_SHARED_INBOX);
    await sync(world.env);
    await deliverDue(world.env);
    world.sent = [];
    world.setPosts([post('2026-12-06-new', '<p>New')]);
    // Any key will do for GitHub's.
    const jwk = (await crypto.subtle.exportKey('jwk', aliceKeys.publicKey)) as JsonWebKey;
    world.remote.set(`${ISSUER}/.well-known/jwks`, { status: 200, body: { keys: [{ ...jwk, kid: 'k1' }] } });
  });

  it('sends what changed', async () => {
    expect((await announce(await signToken(claims, aliceKeys.privateKey))).status).toBe(202);
    expect(world.sent.map((s) => s.body.type)).toEqual(['Create']);
  });

  it('waits until that version is live', async () => {
    expect((await announce(await signToken({ ...claims, run_id: '124' }, aliceKeys.privateKey))).status).toBe(503);
    expect(world.sent).toEqual([]);
  });

  it('listens only to this repository’s main branch', async () => {
    expect((await announce()).status).toBe(401);
    expect((await announce(await signToken(claims, malloryKeys.privateKey))).status).toBe(401);
    for (const other of [
      { repository: 'mallory/jhrmnn.github.io' },
      { ref: 'refs/pull/1/merge' },
      { aud: 'https://github.com/jhrmnn' },
      { iss: 'https://evil.example' },
      { exp: 1 },
    ]) {
      expect((await announce(await signToken({ ...claims, ...other }, aliceKeys.privateKey))).status).toBe(401);
    }
    expect(world.sent).toEqual([]);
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
