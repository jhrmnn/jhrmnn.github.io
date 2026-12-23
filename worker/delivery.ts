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

export function backoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

// Statements that store activities and queue them for inboxes. Returned rather
// than run, so callers can commit them atomically with their own bookkeeping.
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
       SELECT value->>'activity', value->>'inbox', ?2 FROM json_each(?1)`,
    ).bind(JSON.stringify(deliveries), now),
  ];
}

export interface DeliveryReport {
  sent: number;
  retrying: number;
  dropped: number;
}

// Send everything that's due, up to one batch. In chunks, so that a run cut off
// by a limit (signing takes CPU time) keeps what it has done.
export async function deliverDue(env: Env): Promise<DeliveryReport> {
  const total: DeliveryReport = { sent: 0, retrying: 0, dropped: 0 };
  for (let left = Number(env.DELIVERY_BATCH) || DEFAULT_BATCH; left > 0; left -= CHUNK) {
    const limit = Math.min(left, CHUNK);
    const report = await deliverChunk(env, limit);
    total.sent += report.sent;
    total.retrying += report.retrying;
    total.dropped += report.dropped;
    if (report.sent + report.retrying + report.dropped < limit) break;
  }
  return total;
}

async function deliverChunk(env: Env, limit: number): Promise<DeliveryReport> {
  const now = Date.now();
  // Claim atomically: one UPDATE moves the rows' next_at forward, so an
  // overlapping run (webhook and cron at once) can't pick the same rows.
  const { results: claimed } = await env.DB.prepare(
    `UPDATE deliveries SET next_at = ?1, attempts = attempts + 1
     WHERE rowid IN (SELECT rowid FROM deliveries WHERE next_at <= ?2 ORDER BY next_at LIMIT ?3)
     RETURNING rowid, activity, inbox, attempts`,
  ).bind(now + CLAIM_MS, now, limit).all<{ rowid: number; activity: string; inbox: string; attempts: number }>();

  const report: DeliveryReport = { sent: 0, retrying: 0, dropped: 0 };
  if (claimed.length === 0) return report;

  const ids = [...new Set(claimed.map((r) => r.activity))];
  const { results: bodies } = await env.DB.prepare(
    `SELECT id, body FROM activities WHERE id IN (${ids.map(() => '?').join(',')})`,
  ).bind(...ids).all<{ id: string; body: string }>();
  const bodyOf = new Map(bodies.map((b) => [b.id, b.body]));

  const outcomes = await Promise.all(
    claimed.map(async (row) => {
      const body = bodyOf.get(row.activity);
      if (body === undefined) return { row, status: 0, error: 'activity missing' };
      try {
        const res = await signedFetch(env, row.inbox, { method: 'POST', body, actor: JSON.parse(body).actor });
        return { row, status: res.status, error: res.ok ? null : `HTTP ${res.status}` };
      } catch (e) {
        return { row, status: 0, error: (e as Error).message };
      }
    }),
  );

  const updates: D1PreparedStatement[] = [];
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
  return report;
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
