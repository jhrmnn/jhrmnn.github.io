// The outgoing queue, kept in D1. Activities are stored once; each (activity,
// inbox) pair is a delivery row. A run claims due rows, POSTs them signed, and
// deletes them on success or reschedules them with exponential backoff. Each is
// signed as the actor it names, since servers reject any other signer.

import { signedFetch } from './httpsig';
import { Env, Json } from './types';

const MAX_ATTEMPTS = 12; // ~2.5 days of backoff before giving up
const MAX_BACKOFF_MS = 12 * 60 * 60 * 1000;
const CLAIM_MS = 5 * 60 * 1000; // a claimed row is invisible to other runs this long
const DEFAULT_BATCH = 40; // under Workers Free's 50 outbound requests per run
const CHUNK = 10; // sent and recorded together
// Mastodon sorts a profile by when it has processed each post, a few seconds
// give or take, so an inbox gets a pause after every new one.
const CREATE_GAP_MS = 3000;
// How long a run may take. An alarm (sender.ts) gets 15 minutes.
const BUDGET_MS = 5 * 60 * 1000;

export function backoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

// Statements that store activities and queue them for inboxes. Returned rather
// than run, so callers can commit them atomically with their own bookkeeping.
// Each inbox gets its deliveries in the order given here.
export function queue(
  env: Env,
  activities: Json[],
  deliveries: { activity: string; inbox: string }[],
  now: number,
): D1PreparedStatement[] {
  const bodies = activities.map((a) => ({ id: a.id, body: JSON.stringify(a) }));
  return [
    // One that's still stored from before takes the current content.
    env.DB.prepare(
      `INSERT INTO activities (id, body, created_at)
       SELECT value->>'id', value->>'body', ?2 FROM json_each(?1) WHERE true
       ON CONFLICT (id) DO UPDATE SET body = excluded.body, created_at = excluded.created_at`,
    ).bind(JSON.stringify(bodies), now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO deliveries (activity, inbox, next_at)
       SELECT value->>'activity', value->>'inbox', ?2 FROM json_each(?1) ORDER BY key`,
    ).bind(JSON.stringify(deliveries), now),
  ];
}

export interface DeliveryReport {
  sent: number;
  retrying: number;
  dropped: number;
}

interface Claimed {
  rowid: number;
  activity: string;
  inbox: string;
  attempts: number;
}

interface Outcome {
  row: Claimed;
  status: number; // 0 when there was no answer
  error: string | null;
}

// Send what's due: up to one batch, for up to `budget` milliseconds. In chunks,
// so that a run cut off by a limit (signing takes CPU time) keeps what it has
// done. What doesn't fit stays due for the next run.
export async function deliverDue(env: Env, budget = BUDGET_MS): Promise<DeliveryReport> {
  const total: DeliveryReport = { sent: 0, retrying: 0, dropped: 0 };
  const deadline = Date.now() + budget;
  const resumeAt = new Map<string, number>(); // per inbox, after a Create
  for (let left = Number(env.DELIVERY_BATCH) || DEFAULT_BATCH; left > 0; left -= CHUNK) {
    const limit = Math.min(left, CHUNK);
    const { report, claimed, postponed } = await deliverChunk(env, limit, deadline, resumeAt);
    total.sent += report.sent;
    total.retrying += report.retrying;
    total.dropped += report.dropped;
    if (claimed < limit || postponed > 0) break;
  }
  return total;
}

// Send one inbox its rows, one after another. Returns those it got to.
async function deliverTo(
  env: Env,
  rows: Claimed[],
  bodyOf: Map<string, string>,
  deadline: number,
  resumeAt: Map<string, number>,
): Promise<Outcome[]> {
  const gap = Number(env.CREATE_GAP_MS ?? CREATE_GAP_MS);
  const outcomes: Outcome[] = [];
  let unreachable: string | null = null;
  for (const row of rows) {
    const body = bodyOf.get(row.activity);
    if (body === undefined) {
      outcomes.push({ row, status: 0, error: 'activity missing' });
      continue;
    }
    if (unreachable !== null) {
      // Don't wait for every timeout in turn; they're all retried later.
      outcomes.push({ row, status: 0, error: unreachable });
      continue;
    }
    const pause = (resumeAt.get(row.inbox) ?? 0) - Date.now();
    if (Date.now() + Math.max(pause, 0) > deadline) break;
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
    const activity = JSON.parse(body);
    try {
      const res = await signedFetch(env, row.inbox, { method: 'POST', body, actor: activity.actor });
      outcomes.push({ row, status: res.status, error: res.ok ? null : `HTTP ${res.status}` });
    } catch (e) {
      unreachable = (e as Error).message;
      outcomes.push({ row, status: 0, error: unreachable });
    }
    if (activity.type === 'Create') resumeAt.set(row.inbox, Date.now() + gap);
  }
  return outcomes;
}

async function deliverChunk(
  env: Env,
  limit: number,
  deadline: number,
  resumeAt: Map<string, number>,
): Promise<{ report: DeliveryReport; claimed: number; postponed: number }> {
  const now = Date.now();
  // Claim atomically: one UPDATE moves the rows' next_at forward, so an
  // overlapping run can't pick the same rows, and one that's cut off leaves them
  // to be sent again.
  const { results: claimed } = await env.DB.prepare(
    `UPDATE deliveries SET next_at = ?1, attempts = attempts + 1
     WHERE rowid IN (SELECT rowid FROM deliveries WHERE next_at <= ?2 ORDER BY next_at, rowid LIMIT ?3)
     RETURNING rowid, activity, inbox, attempts`,
  ).bind(now + CLAIM_MS, now, limit).all<Claimed>();

  const report: DeliveryReport = { sent: 0, retrying: 0, dropped: 0 };
  if (claimed.length === 0) return { report, claimed: 0, postponed: 0 };

  const ids = [...new Set(claimed.map((r) => r.activity))];
  const { results: bodies } = await env.DB.prepare(
    `SELECT id, body FROM activities WHERE id IN (${ids.map(() => '?').join(',')})`,
  ).bind(...ids).all<{ id: string; body: string }>();
  const bodyOf = new Map(bodies.map((b) => [b.id, b.body]));

  // Different servers at once, each in the order things were queued.
  const byInbox = new Map<string, Claimed[]>();
  for (const row of claimed.sort((a, b) => a.rowid - b.rowid)) {
    byInbox.set(row.inbox, [...(byInbox.get(row.inbox) ?? []), row]);
  }
  const outcomes = (
    await Promise.all([...byInbox.values()].map((rows) => deliverTo(env, rows, bodyOf, deadline, resumeAt)))
  ).flat();

  const updates: D1PreparedStatement[] = [];
  const reached = new Set(outcomes.map((o) => o.row.rowid));
  const postponed = claimed.filter((row) => !reached.has(row.rowid));
  for (const row of postponed) {
    updates.push(
      env.DB.prepare('UPDATE deliveries SET next_at = ?1, attempts = attempts - 1 WHERE rowid = ?2').bind(now, row.rowid),
    );
  }
  for (const { row, status, error } of outcomes) {
    const done = error === null;
    // 404/410: the inbox is gone; drop it, and any followers behind it.
    const gone = status === 404 || status === 410;
    // Other 4xx (except 401 and 429, often transient: clock skew, key cache,
    // rate limits) means the receiver rejects this for good.
    const rejected = status >= 400 && status < 500 && status !== 401 && status !== 429;
    if (done || gone || rejected || row.attempts >= MAX_ATTEMPTS || error === 'activity missing') {
      updates.push(env.DB.prepare('DELETE FROM deliveries WHERE rowid = ?1').bind(row.rowid));
      if (done) report.sent++;
      else {
        report.dropped++;
        console.log(`delivery of ${row.activity} to ${row.inbox} dropped: ${error}`);
      }
      if (status === 410) {
        updates.push(env.DB.prepare('DELETE FROM followers WHERE inbox = ?1').bind(row.inbox));
      }
    } else {
      report.retrying++;
      updates.push(
        env.DB.prepare('UPDATE deliveries SET next_at = ?1, last_error = ?2 WHERE rowid = ?3')
          .bind(Date.now() + backoffMs(row.attempts), error, row.rowid),
      );
    }
  }
  await env.DB.batch(updates);
  return { report, claimed: claimed.length, postponed: postponed.length };
}

// When the next delivery is due, if there are any.
export async function nextDelivery(env: Env): Promise<number | null> {
  return env.DB.prepare('SELECT min(next_at) AS at FROM deliveries').first<number>('at');
}

// Housekeeping: forget sent activities and old inbox ids.
export async function prune(env: Env): Promise<void> {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM activities WHERE created_at < ?1 AND id NOT IN (SELECT activity FROM deliveries)',
    ).bind(dayAgo),
    env.DB.prepare('DELETE FROM seen WHERE at < ?1').bind(Date.now() - 7 * 24 * 60 * 60 * 1000),
  ]);
}
