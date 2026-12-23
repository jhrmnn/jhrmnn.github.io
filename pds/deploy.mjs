// Deploy the Bluesky account's server and, the first time, set it up. Run by the
// "Deploy PDS" workflow (.github/workflows/pds.yaml); see README.md here.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Secp256k1Keypair } from '@atproto/crypto';
import bcrypt from 'bcryptjs';

const WORKER = 'hrmnn-net-pds';
const HOST = 'jan.hrmnn.net';
const RELAY = 'https://bsky.network';

const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env;
const signingKey = process.env.PDS_SIGNING_KEY?.trim();
const password = process.env.PDS_PASSWORD?.replace(/[\r\n]+$/, '');

const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

// Names of the secrets the Worker already has; none if it doesn't exist yet. Any
// other failure stops here, so an existing account is never taken for a new one.
async function existingSecrets() {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${WORKER}/secrets`,
    { headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` } },
  );
  const { success, result, errors } = await response.json();
  if (success) return new Set(result.map(({ name }) => name));
  if (response.status === 404 && errors?.some(({ code }) => code === 10007)) return new Set();
  fail(`Can't list the Worker's secrets: ${JSON.stringify(errors)}`);
}

async function newSecrets(existing) {
  const secrets = {};
  // The key is the account's identity, so one that's in place is never replaced.
  if (!existing.has('SIGNING_KEY')) {
    if (!/^[0-9a-f]{64}$/i.test(signingKey ?? '')) {
      fail('The PDS_SIGNING_KEY secret must be 64 hex digits, from: openssl rand -hex 32');
    }
    const keypair = await Secp256k1Keypair.import(signingKey.toLowerCase());
    secrets.SIGNING_KEY = signingKey.toLowerCase();
    // Not secret, but stored alongside so that it always matches.
    secrets.SIGNING_KEY_PUBLIC = keypair.did().replace('did:key:', '');
  } else if (signingKey) {
    console.log('Keeping the signing key already in Cloudflare.');
  }
  if (password) secrets.PASSWORD_HASH = await bcrypt.hash(password, 10);
  else if (!existing.has('PASSWORD_HASH')) fail('The PDS_PASSWORD secret is missing');
  for (const name of ['AUTH_TOKEN', 'JWT_SECRET']) {
    if (!existing.has(name)) secrets[name] = randomBytes(32).toString('base64url');
  }
  return secrets;
}

function deploy(secrets) {
  const dir = mkdtempSync(join(tmpdir(), 'pds-'));
  try {
    const file = join(dir, 'secrets.json');
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
    // Adds to the secrets already there, in the same step as the code.
    const args = ['wrangler', 'deploy', ...(Object.keys(secrets).length ? ['--secrets-file', file] : [])];
    return spawnSync('npx', args, { stdio: 'inherit' }).status === 0;
  } finally {
    rmSync(dir, { recursive: true });
  }
}

// A new hostname takes a few minutes to get its DNS record and certificate.
async function waitUntilUp() {
  for (let i = 0; i < 30; i++) {
    if (i) await sleep(10);
    try {
      const response = await fetch(`https://${HOST}/xrpc/_health`, { signal: AbortSignal.timeout(10_000) });
      const { status, version } = await response.json();
      if (status === 'ok') return console.log(`Up, running ${version}.`);
    } catch {
      // Not reachable yet, or still the wildcard DNS record's server.
    }
  }
  fail(`Deployed, but https://${HOST} doesn't respond. Run the workflow again in a few minutes.`);
}

async function post(origin, method, body, { token, retries = 0 } = {}) {
  const response = await fetch(`${origin}/xrpc/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  if (!response.ok && retries) {
    await sleep(5);
    return post(origin, method, body, { token, retries: retries - 1 });
  }
  if (!response.ok) fail(`${method} failed: ${response.status} ${await response.text()}`);
  return response.json().catch(() => null);
}

// Check that the password works, and have Bluesky connect to the server and look
// the account up.
async function announce() {
  const { accessJwt } = await post(
    `https://${HOST}`,
    'com.atproto.server.createSession',
    { identifier: HOST, password },
    { retries: 5 }, // The previous version, with the old password, can linger.
  );
  await post(RELAY, 'com.atproto.sync.requestCrawl', { hostname: HOST });
  await sleep(10);
  await post(`https://${HOST}`, 'gg.mk.experimental.emitIdentityEvent', {}, { token: accessJwt });
  console.log(`Announced @${HOST} to Bluesky.`);
}

if (!deploy(await newSecrets(await existingSecrets()))) fail('wrangler deploy failed, see above');
await waitUntilUp();
if (password) await announce();
