// Announce changes to followers. The source of truth is the post records in
// /feed.json (one JSON Feed item per post, built with the site and copied
// here; see posts.py). Sync compares the deployed records, plus the actor profile, with
// what was last announced (the `published` table) and queues the difference:
//
//   a post that wasn't announced yet    -> Create of its Note
//   a post or the profile that changed  -> Update
//   a post that's no longer deployed    -> Delete
//
// The Note itself (/janh/notes/<post>) is only read when it has to be sent.
// Sync takes no input and is idempotent, so it's safe to run on every deploy
// webhook and again from the cron: running it twice queues nothing new.
//
// `published` is keyed by channel, though only this one uses it: Bluesky can be
// asked what's there (bluesky.ts).

import { queueForFollowers } from './delivery';
import { sha256, toHex } from './keys';
import { ACTOR_PATH, AS_CONTEXT, AS_PUBLIC, Env, Json, getSelf, readAsset } from './types';

const CHANNEL = 'activitypub';

export interface SyncReport {
  baseline?: number;
  create: number;
  update: number;
  delete: number;
}

interface Wanted {
  hash: string; // of the source record
  ref: string; // the ActivityPub object's id
  load: () => Promise<Json | null>; // the object to send
}

async function hashOf(obj: Json): Promise<string> {
  return toHex(await sha256(JSON.stringify(obj))).slice(0, 16);
}

export async function sync(env: Env): Promise<SyncReport> {
  const self = await getSelf(env);
  const [feed, actor] = await Promise.all([
    readAsset(env, '/feed.json'),
    readAsset(env, ACTOR_PATH),
  ]);
  if (!feed || !actor) throw new Error(`/feed.json or ${ACTOR_PATH} not deployed`);

  // What followers should have: every post record, and the profile.
  const wanted = new Map<string, Wanted>();
  for (const record of feed.items ?? []) {
    const note = record?._activitypub?.note;
    if (typeof record?.id !== 'string' || typeof note !== 'string') continue;
    wanted.set(record.id, {
      hash: await hashOf(record),
      ref: note,
      load: () => readAsset(env, new URL(note).pathname),
    });
  }
  wanted.set(self.actor, { hash: await hashOf(actor), ref: self.actor, load: async () => actor });

  const now = Date.now();
  const { results: rows } = await env.DB.prepare(
    'SELECT id, ref, hash, deleted FROM published WHERE channel = ?1',
  ).bind(CHANNEL).all<{ id: string; ref: string; hash: string; deleted: number }>();
  const known = new Map(rows.map((r) => [r.id, r]));
  const record = (id: string, ref: string, hash: string, deleted = 0) =>
    env.DB.prepare(
      `INSERT INTO published (channel, id, ref, hash, deleted, changed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (channel, id) DO UPDATE SET ref = ?3, hash = ?4, deleted = ?5, changed_at = ?6`,
    ).bind(CHANNEL, id, ref, hash, deleted, now);

  // First run: everything already on the site counts as announced, so turning
  // federation on doesn't re-post the archive.
  const baselineKey = `baseline:${CHANNEL}`;
  const baseline = await env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind(baselineKey).first();
  if (!baseline) {
    await env.DB.batch([
      ...[...wanted].map(([id, w]) => record(id, w.ref, w.hash)),
      env.DB.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2)').bind(baselineKey, new Date(now).toISOString()),
    ]);
    return { baseline: wanted.size, create: 0, update: 0, delete: 0 };
  }

  const report: SyncReport = { create: 0, update: 0, delete: 0 };
  const statements: D1PreparedStatement[] = [];
  const announce = (activity: Json) => statements.push(...queueForFollowers(env, activity, now));
  const addressing = { to: [AS_PUBLIC], cc: [self.followers] };

  for (const [id, w] of wanted) {
    const row = known.get(id);
    if (row && !row.deleted && row.hash === w.hash) continue;
    const obj = await w.load();
    if (!obj) {
      // Not recorded, so the next sync tries again.
      console.log(`sync: ${w.ref} not deployed; skipping ${id}`);
      continue;
    }
    const isNew = !row || row.deleted;
    if (isNew && id !== self.actor) {
      announce({
        '@context': AS_CONTEXT,
        id: `${w.ref}#create`,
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
        id: `${w.ref}#update-${w.hash}`,
        type: 'Update',
        actor: self.actor,
        ...(obj.updated ? { published: obj.updated } : {}),
        ...addressing,
        object: obj,
      });
      report.update++;
    }
    statements.push(record(id, w.ref, w.hash));
  }

  for (const row of rows) {
    if (row.deleted || wanted.has(row.id)) continue;
    announce({
      '@context': AS_CONTEXT,
      id: `${row.ref}#delete`,
      type: 'Delete',
      actor: self.actor,
      ...addressing,
      object: { id: row.ref, type: 'Tombstone' },
    });
    statements.push(record(row.id, row.ref, row.hash, 1));
    report.delete++;
  }

  if (statements.length > 0) await env.DB.batch(statements);
  return report;
}
