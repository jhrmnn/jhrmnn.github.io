// Announce changes to followers. Compares what's deployed (ap/outbox.json and
// ap/actor.json, written at build time) against what was last announced
// (the `published` table) and queues the difference:
//
//   a Note that wasn't announced yet   -> Create
//   a Note or the actor that changed   -> Update
//   a Note that's no longer deployed   -> Delete
//
// Sync takes no input and is idempotent, so it's safe to run on every deploy
// webhook and again from the cron: running it twice queues nothing new.

import { queueForFollowers } from './delivery';
import { sha256, toHex } from './keys';
import { AS_CONTEXT, AS_PUBLIC, Env, Json, getSelf, readAsset } from './types';

export interface SyncReport {
  baseline?: number;
  create: number;
  update: number;
  delete: number;
}

async function hashOf(obj: Json): Promise<string> {
  return toHex(await sha256(JSON.stringify(obj))).slice(0, 16);
}

export async function sync(env: Env): Promise<SyncReport> {
  const self = await getSelf(env);
  const [outbox, actor] = await Promise.all([
    readAsset(env, '/ap/outbox.json'),
    readAsset(env, '/ap/actor.json'),
  ]);
  if (!outbox || !actor) throw new Error('ap/outbox.json or ap/actor.json not deployed');

  const objects = new Map<string, Json>();
  for (const item of outbox.orderedItems ?? []) {
    if (item?.object?.id) objects.set(item.object.id, item.object);
  }
  objects.set(self.actor, actor);
  const hashes = new Map<string, string>();
  for (const [id, obj] of objects) hashes.set(id, await hashOf(obj));

  const now = Date.now();
  const { results: rows } = await env.DB.prepare('SELECT id, hash, deleted FROM published')
    .all<{ id: string; hash: string; deleted: number }>();
  const known = new Map(rows.map((r) => [r.id, r]));
  const record = (id: string, hash: string, deleted = 0) =>
    env.DB.prepare(
      `INSERT INTO published (id, hash, deleted, changed_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (id) DO UPDATE SET hash = ?2, deleted = ?3, changed_at = ?4`,
    ).bind(id, hash, deleted, now);

  // First run: everything already on the site counts as announced, so turning
  // federation on doesn't re-post the archive.
  const baseline = await env.DB.prepare("SELECT value FROM meta WHERE key = 'baseline'").first();
  if (!baseline) {
    await env.DB.batch([
      ...[...hashes].map(([id, hash]) => record(id, hash)),
      env.DB.prepare("INSERT INTO meta (key, value) VALUES ('baseline', ?1)").bind(new Date(now).toISOString()),
    ]);
    return { baseline: objects.size, create: 0, update: 0, delete: 0 };
  }

  const report: SyncReport = { create: 0, update: 0, delete: 0 };
  const statements: D1PreparedStatement[] = [];
  const announce = (activity: Json) => statements.push(...queueForFollowers(env, activity, now));
  const addressing = { to: [AS_PUBLIC], cc: [self.followers] };

  for (const [id, obj] of objects) {
    const hash = hashes.get(id)!;
    const row = known.get(id);
    if (row && !row.deleted && row.hash === hash) continue;
    const isNew = !row || row.deleted;
    if (isNew && id !== self.actor) {
      announce({
        '@context': AS_CONTEXT,
        id: `${id}#create`,
        type: 'Create',
        actor: self.actor,
        published: obj.published,
        ...addressing,
        object: obj,
      });
      report.create++;
    } else {
      // The id names this version, so an edit gets a fresh activity while
      // retries of the same edit reuse one.
      announce({
        '@context': AS_CONTEXT,
        id: `${id}#update-${hash}`,
        type: 'Update',
        actor: self.actor,
        ...(obj.updated ? { published: obj.updated } : {}),
        ...addressing,
        object: obj,
      });
      report.update++;
    }
    statements.push(record(id, hash));
  }

  for (const row of rows) {
    if (row.deleted || objects.has(row.id)) continue;
    announce({
      '@context': AS_CONTEXT,
      id: `${row.id}#delete`,
      type: 'Delete',
      actor: self.actor,
      ...addressing,
      object: { id: row.id, type: 'Tombstone' },
    });
    statements.push(record(row.id, row.hash, 1));
    report.delete++;
  }

  if (statements.length > 0) await env.DB.batch(statements);
  return report;
}
