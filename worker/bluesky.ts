// Post new notes to the Bluesky account @jan.hrmnn.net, through its own server
// (pds/). Like sync.ts, this compares the deployed post records with the
// `published` table, under its own channel, and is safe to run again:
//
//   a note that wasn't posted yet    -> post it: in full if it fits, otherwise
//                                       an excerpt with a link card
//   a note that's no longer deployed -> delete its post
//   an edited note                   -> nothing; Bluesky posts can't be edited
//
// Without the BLUESKY_APP_PASSWORD secret nothing is sent, and new notes wait.

import { sha256 } from './keys';
import { hashOf, publishedRows, setPublished, takeBaseline } from './published';
import { Env, Json, USER_AGENT, readAsset } from './types';

const CHANNEL = 'atproto';
const COLLECTION = 'app.bsky.feed.post';
const MAX_GRAPHEMES = 300;
const TIMEOUT_MS = 15_000;

export interface BlueskyReport {
  baseline?: number;
  posted: number;
  deleted: number;
  waiting: number; // for the app password, or for the next run after an error
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const graphemes = (text: string) => Array.from(segmenter.segment(text), (s) => s.segment);

// The start of a text that's too long, cut between words.
export function excerpt(text: string): string {
  const start = graphemes(text).slice(0, MAX_GRAPHEMES - 1).join('');
  return start.replace(/\s+\S*$/, '').replace(/[\s,;:–—-]+$/, '') + '…';
}

// The Bluesky post for a note's record (posts.py).
export function blueskyPost(record: Json, createdAt: Date): Json {
  const full = record.title ? `${record.title}\n\n${record.content_text}` : record.content_text;
  const fits = graphemes(full).length <= MAX_GRAPHEMES;
  // Plain text loses links and images, so those notes link to the page too.
  const complete = fits && !/<(a|img)\s/.test(record.content_html);
  return {
    $type: COLLECTION,
    text: fits ? full : excerpt(record.content_text),
    ...(complete
      ? {}
      : {
          embed: {
            $type: 'app.bsky.embed.external',
            external: {
              uri: record.url,
              title: record.title ?? 'Read the full note',
              description: record.title ? 'Read the full note' : '',
            },
          },
        }),
    langs: ['en'],
    createdAt: createdAt.toISOString(),
  };
}

// The post's key, a timestamp id (https://atproto.com/specs/tid). Derived from
// the note alone, so a retry overwrites its own post rather than adding another.
export async function recordKey(record: Json): Promise<string> {
  const hash = new DataView((await sha256(record.id)).buffer);
  const micros = BigInt(Date.parse(record.date_published)) * 1000n + BigInt(hash.getUint32(0) % 1000);
  let bits = (micros << 10n) | BigInt(hash.getUint32(4) % 1024);
  let key = '';
  for (let i = 0; i < 13; i++, bits >>= 5n) key = '234567abcdefghijklmnopqrstuvwxyz'[Number(bits & 31n)] + key;
  return key;
}

async function call(env: Env, method: string, body: Json, token?: string): Promise<Json> {
  const res = await fetch(`${env.BLUESKY_PDS}/xrpc/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${method}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

export async function syncBluesky(env: Env): Promise<BlueskyReport> {
  const feed = await readAsset(env, '/feed.json');
  if (!feed) throw new Error('/feed.json not deployed');
  const records: Json[] = feed.items ?? [];

  const baseline = await Promise.all(records.map(async (r) => ({ id: r.id, ref: '', hash: await hashOf(r) })));
  if (await takeBaseline(env, CHANNEL, baseline)) {
    return { baseline: records.length, posted: 0, deleted: 0, waiting: 0 };
  }

  const rows = await publishedRows(env, CHANNEL);
  const live = new Set(rows.filter((row) => !row.deleted).map((row) => row.id));
  const deployed = new Set(records.map((r) => r.id));
  const fresh = records.filter((r) => !live.has(r.id)).reverse(); // oldest first
  const gone = rows.filter((row) => !row.deleted && !deployed.has(row.id));

  const report: BlueskyReport = { posted: 0, deleted: 0, waiting: fresh.length + gone.length };
  if (report.waiting === 0 || !env.BLUESKY_APP_PASSWORD) return report;

  const session = await call(env, 'com.atproto.server.createSession', {
    identifier: env.BLUESKY_HANDLE,
    password: env.BLUESKY_APP_PASSWORD.trim(),
  });
  // Each is recorded as soon as it's done, and a failure doesn't hold up the rest.
  const attempt = async (id: string, action: () => Promise<void>) => {
    try {
      await action();
      report.waiting--;
    } catch (e) {
      console.log(`bluesky: ${id}: ${(e as Error).message}`);
    }
  };
  for (const record of fresh) {
    await attempt(record.id, async () => {
      const { uri } = await call(env, 'com.atproto.repo.putRecord', {
        repo: session.did,
        collection: COLLECTION,
        rkey: await recordKey(record),
        record: blueskyPost(record, new Date()),
      }, session.accessJwt);
      await setPublished(env, CHANNEL, { id: record.id, ref: uri, hash: await hashOf(record) }).run();
      report.posted++;
    });
  }
  for (const row of gone) {
    await attempt(row.id, async () => {
      // Notes from before the baseline were never posted.
      if (row.ref) {
        await call(env, 'com.atproto.repo.deleteRecord', {
          repo: session.did,
          collection: COLLECTION,
          rkey: row.ref.split('/').pop(),
        }, session.accessJwt);
        report.deleted++;
      }
      await setPublished(env, CHANNEL, row, 1).run();
    });
  }
  return report;
}
