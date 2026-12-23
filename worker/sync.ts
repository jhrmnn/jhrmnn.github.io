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
// `published` is keyed by channel: Bluesky tracks the same records on its own
// (bluesky.ts).

import { queueForFollowers } from './delivery';
import { hashOf, publishedRows, setPublished, takeBaseline } from './published';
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
  const baseline = [...wanted].map(([id, { ref, hash }]) => ({ id, ref, hash }));
  if (await takeBaseline(env, CHANNEL, baseline)) {
    return { baseline: wanted.size, create: 0, update: 0, delete: 0 };
  }

  const rows = await publishedRows(env, CHANNEL);
  const known = new Map(rows.map((r) => [r.id, r]));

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
    statements.push(setPublished(env, CHANNEL, { id, ref: w.ref, hash: w.hash }));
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
    statements.push(setPublished(env, CHANNEL, row, 1));
    report.delete++;
  }

  if (statements.length > 0) await env.DB.batch(statements);
  return report;
}
