// When Sender runs, and above all when it doesn't.

import { env as testEnv, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sender, sender, wake } from '../sender';
import type { Env } from '../types';
import { ALICE, APP_PASSWORD, CI_RUN, KeyPair, REMOTE_SHARED_INBOX, World, post, resetDb, rows, rsaKeyPair } from './helpers';

const MINUTE = 60_000;

let keys: KeyPair;
let world: World;

beforeAll(async () => {
  keys = await rsaKeyPair();
});

beforeEach(async () => {
  await resetDb();
  world = new World(keys, keys);
  world.setPosts([post('2026-12-01-first', '<p>First')]);
  world.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const follow = (since: number) =>
  world.env.DB.prepare('INSERT INTO followers (actor, inbox, since) VALUES (?1, ?2, ?3)').bind(ALICE, REMOTE_SHARED_INBOX, since).run();

// A Sender in this test's world. `ring` is its alarm going off, and returns in how
// many milliseconds the next one does.
async function withSender(test: (sender: Sender, ring: () => Promise<number | null>, alarm: () => Promise<number | null>) => Promise<void>) {
  await runInDurableObject(testEnv.SENDER.get(testEnv.SENDER.newUniqueId()), async (_, state) => {
    const sender = new Sender(state, world.env);
    const alarm = async () => {
      const at = await state.storage.getAlarm();
      return at && at - Date.now();
    };
    await test(sender, async () => {
      await state.storage.deleteAlarm(); // as when it goes off
      await sender.alarm();
      return alarm();
    }, alarm);
    await state.storage.deleteAlarm();
  });
}

function expectIn(actual: number | null, ms: number) {
  expect(actual).toBeGreaterThan(ms - 2000);
  expect(actual).toBeLessThan(ms + 2000);
}

describe('the sender', () => {
  it('is idle when everything is sent', async () => {
    await follow(0);
    await withSender(async (_, ring) => {
      expect(await ring()).toBeNull();
      expect(world.sent.map((s) => s.body.type)).toEqual(['Create', 'Update']);
      expect(await ring()).toBeNull();
      expect(world.sent).toHaveLength(2);
    });
  });

  it('comes back for a new follower’s server, once it had time for our Accept', async () => {
    await follow(Date.now());
    await withSender(async (_, ring) => {
      expectIn(await ring(), MINUTE);
      expect(world.sent).toEqual([]);
      await world.env.DB.prepare('UPDATE followers SET since = since - 60000').run();
      expect(await ring()).toBeNull();
      expect(world.sent).toHaveLength(2);
    });
  });

  it('waits for the Accept rather than for the posts, if that’s late', async () => {
    await follow(0);
    await world.env.DB.batch([
      world.env.DB.prepare(`INSERT INTO activities VALUES ('x#accepts/1', '{}', ?1)`).bind(Date.now()),
      world.env.DB.prepare(`INSERT INTO deliveries (activity, inbox, next_at) VALUES ('x#accepts/1', ?1, ?2)`)
        .bind(`${ALICE}/inbox`, Date.now() + 10 * MINUTE),
    ]);
    await withSender(async (_, ring) => {
      expectIn(await ring(), 10 * MINUTE);
      expect(world.sent).toEqual([]);
    });
  });

  it('comes back when a failed delivery is due again', async () => {
    await follow(0);
    world.inboxStatus = () => 503;
    await withSender(async (_, ring) => {
      expectIn(await ring(), MINUTE);
      await world.env.DB.prepare('UPDATE deliveries SET next_at = 0').run();
      expectIn(await ring(), 2 * MINUTE);
      await world.env.DB.prepare('UPDATE deliveries SET next_at = 0').run();
      world.inboxStatus = () => 202;
      expect(await ring()).toBeNull();
    });
  });

  it('carries on soon with what didn’t fit into a run', async () => {
    await follow(0);
    world.env.DELIVERY_BATCH = '1';
    await withSender(async (_, ring) => {
      expectIn(await ring(), 5000);
      expect(await ring()).toBeNull();
      expect(world.sent).toHaveLength(2);
    });
  });

  it('tries again later and later while something is down, and still delivers', async () => {
    await follow(0);
    world.env.BLUESKY_APP_PASSWORD = APP_PASSWORD;
    world.bluesky.down = true;
    await withSender(async (_, ring) => {
      expectIn(await ring(), MINUTE);
      expect(world.sent).toHaveLength(2);
      expectIn(await ring(), 2 * MINUTE);
      world.bluesky.down = false;
      expect(await ring()).toBeNull();
      expect(world.bluesky.posts.size).toBe(1);
      world.bluesky.down = true;
      expectIn(await ring(), MINUTE);
    });
  });

  it('doesn’t rush when sync fails with a new follower waiting', async () => {
    await follow(0);
    world.site.delete('/feed.json');
    await withSender(async (_, ring) => {
      expectIn(await ring(), MINUTE);
      expectIn(await ring(), 2 * MINUTE);
    });
  });

  it('runs at once when woken, whatever it was waiting for', async () => {
    await withSender(async (object, _, alarm) => {
      await object.wake();
      expect(await alarm()).toBeLessThanOrEqual(0);
      expect(await rows('SELECT * FROM deliveries')).toEqual([]);
    });
  });

  it('is reached through the Worker’s binding', async () => {
    // Without a site here every run fails, so it comes back.
    await wake(testEnv as unknown as Env);
    const stub = sender(testEnv as unknown as Env);
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (_, { storage }) => {
      expectIn((await storage.getAlarm())! - Date.now(), MINUTE);
      await storage.deleteAlarm();
    });
  });

  it('only announces the version that it runs', async () => {
    await withSender(async (object, _, alarm) => {
      expect(await object.deployed('124')).toBe(false);
      expect(await alarm()).toBeNull();
      expect(await object.deployed(CI_RUN)).toBe(true);
      expect(await alarm()).not.toBeNull();
    });
  });
});
