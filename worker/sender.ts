// Sends everything that goes out: what a deploy changed (sync.ts, bluesky.ts) and
// the queue (delivery.ts). It's a Durable Object, of which there's only one, so
// runs never overlap.
//
// Nothing here runs on a schedule. A run starts when something happens: a deploy,
// or a request that queued something. At its end the object sets an alarm if
// there's something left to do, for when that's due, and otherwise it's idle:
//
//   a delivery that failed or didn't fit   -> when it's due again
//   a new follower's server without posts  -> once it had time for our Accept
//   a run that failed                      -> later and later

import { DurableObject } from 'cloudflare:workers';
import { syncBluesky } from './bluesky';
import { backoffMs, deliverDue, nextDelivery, prune } from './delivery';
import { nextNewServer, sync } from './sync';
import type { Env } from './types';

// Between runs, so that posts to the same server stay apart (CREATE_GAP_MS).
const PAUSE_MS = 5000;

export function sender(env: Env) {
  return env.SENDER.getByName('sender');
}

// There's something to send.
export async function wake(env: Env): Promise<void> {
  await sender(env).wake();
}

export interface RunReport {
  ok: boolean;
  next: number | null; // when there's more to do, apart from trying again if not ok
}

// Send what there is to send. Trouble in one part never holds up the others.
export async function run(env: Env): Promise<RunReport> {
  const attempt = async <T>(what: string, work: Promise<T>): Promise<T | null> => {
    try {
      const report = await work;
      console.log(`${what}: ${JSON.stringify(report)}`);
      return report;
    } catch (e) {
      console.log(`${what}: ${(e as Error).message}`);
      return null;
    }
  };
  const synced = await attempt('sync', sync(env));
  const [delivered, bluesky] = await Promise.all([
    attempt('deliver', deliverDue(env)),
    attempt('bluesky', syncBluesky(env)),
  ]);
  await prune(env);

  // Without the password Bluesky is turned off, so there's nothing to try again.
  const mirrored = bluesky && (bluesky.waiting === 0 || !env.BLUESKY_APP_PASSWORD);
  // If sync fails, new servers wait for the next try, too.
  const due = [await nextDelivery(env), synced && (await nextNewServer(env))].filter((at) => at !== null);
  return { ok: !!(synced && delivered && mirrored), next: due.length > 0 ? Math.min(...due) : null };
}

export class Sender extends DurableObject<Env> {
  async wake(): Promise<void> {
    await this.runBy(Date.now());
  }

  // Whether this is the version that the given CI run deployed; if so, send what
  // changed. Asked here since the object can be behind the rest of the Worker.
  async deployed(ciRun: string): Promise<boolean> {
    if (this.env.VERSION.tag !== ciRun) return false;
    await this.wake();
    return true;
  }

  async alarm(): Promise<void> {
    const { ok, next } = await run(this.env).catch((e) => {
      console.log(`run: ${(e as Error).message}`);
      return { ok: false, next: null };
    });
    const { kv } = this.ctx.storage;
    const failures = ok ? 0 : (kv.get<number>('failures') ?? 0) + 1;
    kv.put('failures', failures);
    const now = Date.now();
    if (next !== null) await this.runBy(Math.max(next, now + PAUSE_MS));
    if (!ok) await this.runBy(now + backoffMs(failures));
  }

  // There's one alarm, so the earliest wins. During a run it's unset, unless
  // something happened meanwhile.
  private async runBy(at: number): Promise<void> {
    const set = await this.ctx.storage.getAlarm();
    if (set === null || at < set) await this.ctx.storage.setAlarm(at);
  }
}
