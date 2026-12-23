// The `published` table: what was last announced, per channel (`activitypub`,
// `atproto`). Each channel compares it with the deployed post records on its own.

import { sha256, toHex } from './keys';
import { Env, Json } from './types';

export interface PublishedRow {
  id: string; // the post record's id
  ref: string; // what the channel calls it: a Note's id, a Bluesky post's at:// URI
  hash: string; // of the version announced
  deleted: number;
}

export async function hashOf(obj: Json): Promise<string> {
  return toHex(await sha256(JSON.stringify(obj))).slice(0, 16);
}

export async function publishedRows(env: Env, channel: string): Promise<PublishedRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT id, ref, hash, deleted FROM published WHERE channel = ?1',
  ).bind(channel).all<PublishedRow>();
  return results;
}

export function setPublished(env: Env, channel: string, row: Omit<PublishedRow, 'deleted'>, deleted = 0): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO published (channel, id, ref, hash, deleted, changed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (channel, id) DO UPDATE SET ref = ?3, hash = ?4, deleted = ?5, changed_at = ?6`,
  ).bind(channel, row.id, row.ref, row.hash, deleted, Date.now());
}

// A channel's first run: everything already on the site counts as announced, so
// turning the channel on doesn't re-post the archive. Returns whether it was one.
export async function takeBaseline(env: Env, channel: string, rows: Omit<PublishedRow, 'deleted'>[]): Promise<boolean> {
  const key = `baseline:${channel}`;
  if (await env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind(key).first()) return false;
  await env.DB.batch([
    ...rows.map((row) => setPublished(env, channel, row)),
    env.DB.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2)').bind(key, new Date().toISOString()),
  ]);
  return true;
}
