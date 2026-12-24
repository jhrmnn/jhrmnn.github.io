// Wait until the Bluesky account is like the site in _ap/, and fail if that takes
// too long or needs a decision. Run by CI after a deploy, while the Worker brings
// the account up to date (bluesky.ts). Only reads public data.
//
//   node worker/check-bluesky.mjs [minutes to wait]

import { readFile } from 'node:fs/promises';
import { readSite } from './bluesky.ts';
import { verifyBluesky } from './verify-bluesky.ts';

const INTERVAL_MS = 20_000;
const env = { BLUESKY_DID: 'did:web:jan.hrmnn.net', BLUESKY_PDS: 'https://jan.hrmnn.net' };

const deadline = Date.now() + Number(process.argv[2] ?? 0) * 60_000;
const site = await readSite(async (path) => JSON.parse(await readFile(new URL(`../_ap${path}`, import.meta.url), 'utf8')));

let findings;
let last;
for (;;) {
  findings = await verifyBluesky(env, site).catch((e) => ({ pending: [`couldn't check: ${e.message}`], stuck: [] }));
  const { pending } = findings;
  if (pending.length > 0 && pending.join() !== last) console.log(['Waiting:', ...pending].join('\n  '));
  last = pending.join();
  if (pending.length === 0 || Date.now() + INTERVAL_MS > deadline) break;
  await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
}

for (const problem of findings.pending) console.log(`::error::${problem}`);
for (const problem of findings.stuck) {
  console.log(`::error::${problem}. Delete the post on Bluesky to have it posted again, or undo the edit.`);
}
if (findings.pending.length > 0) console.log('See the logs of the Worker hrmnn-net-ap; it tries again, later and later.');
if (findings.pending.length + findings.stuck.length > 0) process.exit(1);
console.log(`Bluesky is up to date: ${site.notes.length} notes and the profile.`);
