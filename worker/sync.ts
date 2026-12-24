// Bring every follower's server up to date with the site. The source of truth is
// the post records in /feed.json (one JSON Feed item per post, built with the
// site and copied here; see posts.py), plus the actor profile. Servers can't be
// asked what they have, so the `sent` table keeps what each inbox was sent, and
// sync queues the difference:
//
//   a post the server wasn't sent yet   -> Create of its Note
//   a post or the profile that changed  -> Update
//   a post that's no longer deployed    -> Delete
//
// Posts are known by their Note's id. One with a new
// `fediverse_version` (posts.py) has a new id, so its old Note is deleted and the new one created.
//
// Mastodon sorts a profile by when posts arrived, so they go out oldest first,
// with pauses (delivery.ts). The profile goes last: servers then fetch the
// pinned posts, which would put those ahead of the others.
//
// A new follower's server was sent nothing, so it gets everything. It may still
// have copies from before (someone looked a post up), and ignores a Create of a
// Note it has. So it also gets an Update of every edited post, and a Delete of
// every post there ever was. Receivers go by the Note's id, which makes sending
// something twice harmless.
//
// The Note itself (/janh/notes/<post>) is only read when it has to be sent.
// Sync takes no input and is idempotent, so it's safe to run whenever there's
// anything to send (sender.ts): running it twice queues nothing new.

import { queue } from './delivery';
import { sha256, toHex } from './keys';
import { ACTOR_PATH, AS_CONTEXT, AS_PUBLIC, Env, Json, getSelf, readAsset } from './types';

const CHANNEL = 'activitypub';
const DELETED = 'deleted';
// How long a new follower's server gets to process our Accept. Mastodon drops
// posts from accounts that nobody there follows yet.
const SETTLE_MS = 60 * 1000;

export interface SyncReport {
  create: number;
  update: number;
  delete: number;
}

// Something an inbox doesn't have in its current version.
interface Missing {
  inbox: string;
  since: number; // when the server's first follower came
  known: number; // whether the inbox was sent anything before
  id: string; // the ActivityPub object's
  version: string;
  had: string | null; // the version it was sent last
}

const UNANSWERED = `SELECT inbox FROM deliveries WHERE activity LIKE '%#accepts/%'`;
const hostsOf = (rows: unknown[]) => new Set((rows as { inbox: string }[]).map((r) => new URL(r.inbox).host));

// When the next new follower's server can be sent the posts, if there is one. Those
// still waiting for our Accept don't count: its delivery is due before that.
export async function nextNewServer(env: Env): Promise<number | null> {
  const [fresh, unanswered] = await env.DB.batch([
    env.DB.prepare('SELECT inbox, min(since) AS since FROM followers WHERE inbox NOT IN (SELECT inbox FROM sent) GROUP BY inbox'),
    env.DB.prepare(UNANSWERED),
  ]);
  const accepting = hostsOf(unanswered.results);
  const ready = (fresh.results as { inbox: string; since: number }[]).filter((r) => !accepting.has(new URL(r.inbox).host));
  return ready.length > 0 ? Math.min(...ready.map((r) => r.since)) + SETTLE_MS : null;
}

async function hashOf(obj: unknown): Promise<string> {
  return toHex(await sha256(JSON.stringify(obj))).slice(0, 16);
}

export async function sync(env: Env): Promise<SyncReport> {
  const self = await getSelf(env);
  const [feed, actor] = await Promise.all([
    readAsset(env, '/feed.json'),
    readAsset(env, ACTOR_PATH),
  ]);
  if (!Array.isArray(feed?.items) || !actor) throw new Error(`/feed.json or ${ACTOR_PATH} not deployed`);

  // What's on the site: every post record, and the profile. The pinned posts
  // count as part of it, since servers read them again when it's updated.
  const pinned = actor.featured ? await readAsset(env, new URL(actor.featured).pathname) : null;
  const site = [{ id: self.actor, hash: await hashOf([actor, pinned]) }];
  const order = new Map<string, number>([[self.actor, Infinity]]);
  for (const record of feed.items) {
    const note = record?._activitypub?.note;
    if (typeof note !== 'string') continue;
    site.push({ id: note, hash: await hashOf(record) });
    order.set(note, Date.parse(record.date_published));
  }

  const now = Date.now();
  const deployed = JSON.stringify(site);
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO published (channel, id, hash, deleted, changed_at)
       SELECT ?1, value->>'id', value->>'hash', 0, ?2 FROM json_each(?3) WHERE true
       ON CONFLICT (channel, id) DO UPDATE
       SET hash = excluded.hash, deleted = 0, changed_at = excluded.changed_at
       WHERE hash <> excluded.hash OR deleted`,
    ).bind(CHANNEL, now, deployed),
    env.DB.prepare(
      `UPDATE published SET deleted = 1, changed_at = ?2
       WHERE channel = ?1 AND NOT deleted AND id NOT IN (SELECT value->>'id' FROM json_each(?3))`,
    ).bind(CHANNEL, now, deployed),
    // Without followers there we stop sending, so what they have gets outdated.
    env.DB.prepare('DELETE FROM sent WHERE inbox NOT IN (SELECT inbox FROM followers)'),
    env.DB.prepare(
      `SELECT f.inbox, f.since, EXISTS (SELECT 1 FROM sent WHERE inbox = f.inbox) AS known,
              p.id, p.version, s.version AS had
       FROM (SELECT inbox, min(since) AS since FROM followers GROUP BY inbox) f
       CROSS JOIN (SELECT id, iif(deleted, ?2, hash) AS version FROM published WHERE channel = ?1) p
       LEFT JOIN sent s ON s.inbox = f.inbox AND s.id = p.id
       WHERE s.version IS NOT p.version`,
    ).bind(CHANNEL, DELETED),
    env.DB.prepare(UNANSWERED),
  ]);
  const rank = (m: Missing) => order.get(m.id) ?? 0; // removed ones first
  const missing = (results[3].results as Missing[]).sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
  const accepting = hostsOf(results[4].results);

  const activities = new Map<string, Json>();
  const deliveries: { activity: string; inbox: string }[] = [];
  const sent: { inbox: string; id: string; version: string }[] = [];
  const addressing = { to: [AS_PUBLIC], cc: [self.followers] };
  const send = (inbox: string, id: string, type: string, object: Json, extra: Json = {}) => {
    activities.set(id, { '@context': AS_CONTEXT, id, type, actor: self.actor, ...extra, ...addressing, object });
    deliveries.push({ activity: id, inbox });
  };

  const objects = new Map<string, Json | null>([[self.actor, actor]]);
  for (const { inbox, since, known, id, version, had } of missing) {
    // Not before the follow is through; a later sync does it (nextNewServer).
    if (!known && (since > now - SETTLE_MS || accepting.has(new URL(inbox).host))) continue;

    if (version === DELETED) {
      send(inbox, `${id}#delete`, 'Delete', { id, type: 'Tombstone' });
    } else {
      if (!objects.has(id)) {
        objects.set(id, await readAsset(env, new URL(id).pathname));
        if (!objects.get(id)) console.log(`sync: ${id} not deployed; skipping`);
      }
      const obj = objects.get(id);
      if (!obj) continue; // not recorded, so the next sync tries again
      const isNew = id !== self.actor && (had === null || had === DELETED);
      if (isNew) send(inbox, `${id}#create`, 'Create', obj, { published: obj.published });
      if (!isNew || obj.updated) {
        // The id names this version, so an edit gets a fresh activity while
        // retries of the same edit reuse one.
        send(inbox, `${id}#update-${version}`, 'Update', obj, obj.updated ? { published: obj.updated } : {});
      }
    }
    sent.push({ inbox, id, version });
  }

  if (sent.length > 0) {
    await env.DB.batch([
      ...queue(env, [...activities.values()], deliveries, now),
      env.DB.prepare(
        `INSERT INTO sent (inbox, id, version)
         SELECT value->>'inbox', value->>'id', value->>'version' FROM json_each(?1) WHERE true
         ON CONFLICT (inbox, id) DO UPDATE SET version = excluded.version`,
      ).bind(JSON.stringify(sent)),
    ]);
  }
  const count = (type: string) => [...activities.values()].filter((a) => a.type === type).length;
  return { create: count('Create'), update: count('Update'), delete: count('Delete') };
}
