// HTTP message signatures. Outgoing requests are signed with draft-cavage
// (rsa-sha256), which every Fediverse server accepts. Incoming requests are
// verified in either format: draft-cavage, or RFC 9421 (what Mastodon 4.5+ and
// Fedify can send).

import { b64ToBytes, bytesToB64, getPrivateKey, importPublicKey, sha256 } from './keys';
import { AP_CONTENT_TYPE, Env, Json, USER_AGENT, getSelf } from './types';

const enc = new TextEncoder();
// How far a signature's date may be from now. Matches Mastodon's tolerance,
// which is what senders are built against.
export const MAX_SKEW_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

export class VerifyError extends Error {
  // `gone`: the signing key's document answered 404/410, i.e. the account no
  // longer exists. The inbox uses this to accept an actor's own Delete.
  constructor(message: string, readonly gone = false) {
    super(message);
  }
}

export interface Verified {
  actor: string; // id of the actor that owns the verified key
  doc: Json; // that actor's document
}

// ---------------------------------------------------------------- signing

export async function digestHeader(body: string): Promise<string> {
  return 'SHA-256=' + bytesToB64(await sha256(body));
}

// Send a request signed as our actor: `(request-target) host date` plus
// `digest` when there's a body. `actor` signs as another actor of ours, e.g. a
// retired one saying goodbye; they all use the same key, under their own id.
export async function signedFetch(
  env: Env,
  url: string,
  opts: { method: 'GET' | 'POST'; body?: string; actor?: string },
): Promise<Response> {
  const keyId = opts.actor ? `${opts.actor}#main-key` : (await getSelf(env)).keyId;
  const u = new URL(url);
  const date = new Date().toUTCString();
  const values: Record<string, string> = {
    '(request-target)': `${opts.method.toLowerCase()} ${u.pathname}${u.search}`,
    host: u.host,
    date,
  };
  const headers: Record<string, string> = {
    date,
    accept: AP_CONTENT_TYPE,
    'user-agent': USER_AGENT,
  };
  if (opts.body !== undefined) {
    values.digest = headers.digest = await digestHeader(opts.body);
    headers['content-type'] = AP_CONTENT_TYPE;
  }
  const names = Object.keys(values);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    await getPrivateKey(env.AP_PRIVATE_KEY),
    enc.encode(names.map((n) => `${n}: ${values[n]}`).join('\n')),
  );
  headers.signature =
    `keyId="${keyId}",algorithm="rsa-sha256",` +
    `headers="${names.join(' ')}",signature="${bytesToB64(signature)}"`;
  return fetch(url, {
    method: opts.method,
    headers,
    body: opts.body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

// A signed GET for an ActivityPub document, so servers that require signed
// fetches ("authorized fetch") still answer.
export async function fetchDocument(env: Env, url: string): Promise<Json> {
  if (!url.startsWith('https://')) throw new VerifyError(`not an https URL: ${url}`);
  const res = await signedFetch(env, url, { method: 'GET' });
  if (res.status === 404 || res.status === 410) {
    throw new VerifyError(`${url} -> ${res.status}`, true);
  }
  if (!res.ok) throw new VerifyError(`${url} -> ${res.status}`);
  return res.json();
}

// ------------------------------------------------------------ public keys

interface ResolvedKey {
  pem: string;
  actor: string;
  doc: Json;
  at: number;
}

const KEY_TTL_MS = 60 * 60 * 1000;
const keyCache = new Map<string, ResolvedKey>();

export function clearKeyCache(): void {
  keyCache.clear();
}

function keysOf(doc: Json): Json[] {
  return [doc?.publicKey].flat().filter((k) => k && typeof k === 'object');
}

// Find the public key `keyId` and the actor that owns it. The key id usually
// points into the actor document (`…/users/x#main-key`); some servers publish a
// separate key document with an `owner`, which must list the key back.
async function resolveKey(env: Env, keyId: string, fresh = false): Promise<ResolvedKey> {
  const cached = keyCache.get(keyId);
  if (!fresh && cached && Date.now() - cached.at < KEY_TTL_MS) return cached;

  let doc = await fetchDocument(env, keyId.split('#')[0]);
  let keys = keysOf(doc);
  let key = keys.find((k) => k.id === keyId) ?? (keys.length === 1 ? keys[0] : undefined);
  if (!key && typeof doc.publicKeyPem === 'string' && typeof doc.owner === 'string') {
    key = doc;
    doc = await fetchDocument(env, doc.owner);
    if (!keysOf(doc).some((k) => k.id === keyId)) {
      throw new VerifyError(`owner ${doc.id} does not list key ${keyId}`);
    }
  }
  if (typeof key?.publicKeyPem !== 'string') throw new VerifyError(`no public key ${keyId}`);
  const actor = doc.id;
  if (typeof actor !== 'string' || new URL(actor).origin !== new URL(keyId).origin) {
    throw new VerifyError(`key ${keyId} is not owned by an actor on its own server`);
  }
  if (key.owner !== undefined && key.owner !== actor) {
    throw new VerifyError(`key ${keyId} names owner ${key.owner}, not ${actor}`);
  }
  const resolved = { pem: key.publicKeyPem, actor, doc, at: Date.now() };
  keyCache.set(keyId, resolved);
  return resolved;
}

// Verify `signature` over `data` with key `keyId`; on failure with a cached key,
// refetch once in case the sender rotated it.
async function verifyWithKey(
  env: Env,
  keyId: string,
  algorithm: SubtleCryptoImportKeyAlgorithm,
  signParams: string | SubtleCryptoSignAlgorithm,
  signature: Uint8Array<ArrayBuffer>,
  data: string,
): Promise<Verified> {
  for (const fresh of [false, true]) {
    const wasCached = !fresh && keyCache.has(keyId);
    const key = await resolveKey(env, keyId, fresh);
    const pub = await importPublicKey(key.pem, algorithm);
    if (await crypto.subtle.verify(signParams, pub, signature, enc.encode(data))) {
      return { actor: key.actor, doc: key.doc };
    }
    if (!wasCached) break;
  }
  throw new VerifyError('signature does not verify');
}

function checkTime(ms: number, what: string): void {
  if (!Number.isFinite(ms)) throw new VerifyError(`unparseable ${what}`);
  if (Math.abs(Date.now() - ms) > MAX_SKEW_MS) throw new VerifyError(`${what} too far from now`);
}

// ----------------------------------------------------------- verification

export async function verifyRequest(env: Env, request: Request, body: string): Promise<Verified> {
  if (request.headers.has('signature-input')) return await verifyRfc9421(env, request, body);
  if (request.headers.has('signature')) return await verifyCavage(env, request, body);
  throw new VerifyError('request is not signed');
}

// draft-cavage-http-signatures-12, as used by Mastodon since forever.
async function verifyCavage(env: Env, request: Request, body: string): Promise<Verified> {
  const params: Record<string, string> = {};
  const re = /(\w+)=(?:"([^"]*)"|([^",]+))/g;
  for (const m of request.headers.get('signature')!.matchAll(re)) {
    params[m[1]] = m[2] ?? m[3];
  }
  if (!params.keyId || !params.signature) throw new VerifyError('malformed Signature header');
  if (params.algorithm && !['rsa-sha256', 'hs2019'].includes(params.algorithm)) {
    throw new VerifyError(`unsupported algorithm ${params.algorithm}`);
  }
  const names = (params.headers ?? 'date').toLowerCase().trim().split(/\s+/);
  const required = ['(request-target)', 'host', names.includes('(created)') ? '(created)' : 'date'];
  if (body.length > 0) required.push('digest');
  for (const n of required) {
    if (!names.includes(n)) throw new VerifyError(`signature does not cover ${n}`);
  }

  const url = new URL(request.url);
  const values: string[] = [];
  for (const n of names) {
    let v: string | null;
    if (n === '(request-target)') v = `${request.method.toLowerCase()} ${url.pathname}${url.search}`;
    else if (n === '(created)') v = params.created ?? null;
    else if (n === '(expires)') v = params.expires ?? null;
    else if (n === 'host') v = request.headers.get('host') ?? url.host;
    else v = request.headers.get(n);
    if (v === null) throw new VerifyError(`signed header ${n} is missing`);
    values.push(`${n}: ${v}`);
  }
  if (names.includes('date')) checkTime(Date.parse(request.headers.get('date')!), 'Date');
  if (names.includes('(created)')) checkTime(Number(params.created) * 1000, 'created');
  if (params.expires && Number(params.expires) * 1000 < Date.now()) {
    throw new VerifyError('signature expired');
  }
  if (names.includes('digest')) await checkDigest(request.headers.get('digest')!, body);

  return verifyWithKey(
    env,
    params.keyId,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    'RSASSA-PKCS1-v1_5',
    b64ToBytes(params.signature),
    values.join('\n'),
  );
}

async function checkDigest(header: string, body: string): Promise<void> {
  const expected = bytesToB64(await sha256(body));
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (part.slice(0, i).trim().toLowerCase() === 'sha-256') {
      if (part.slice(i + 1).trim() === expected) return;
      throw new VerifyError('Digest does not match body');
    }
  }
  throw new VerifyError('Digest has no SHA-256');
}

// RFC 9421 HTTP Message Signatures.
async function verifyRfc9421(env: Env, request: Request, body: string): Promise<Verified> {
  const inputs = parseDictionary(request.headers.get('signature-input')!);
  const sigs = parseDictionary(request.headers.get('signature') ?? '');
  const label = [...inputs.keys()].find((l) => sigs.has(l));
  if (!label) throw new VerifyError('no signature matches Signature-Input');
  const raw = inputs.get(label)!;
  const { components, params } = parseInnerList(raw);
  const sigValue = sigs.get(label)!;
  if (!/^:[A-Za-z0-9+/=]*:$/.test(sigValue)) throw new VerifyError('malformed Signature');

  const has = (c: string) => components.includes(c);
  if (!has('@method')) throw new VerifyError('signature does not cover @method');
  if (!has('@target-uri') && !(has('@authority') && (has('@path') || has('@request-target')))) {
    throw new VerifyError('signature does not cover the target URI');
  }
  if (body.length > 0 && !has('content-digest')) {
    throw new VerifyError('signature does not cover content-digest');
  }
  if (typeof params.keyid !== 'string') throw new VerifyError('signature has no keyid');
  if (typeof params.created !== 'number') throw new VerifyError('signature has no created');
  checkTime(params.created * 1000, 'created');
  if (typeof params.expires === 'number' && params.expires * 1000 < Date.now()) {
    throw new VerifyError('signature expired');
  }

  const url = new URL(request.url);
  const lines = components.map((c) => {
    let v: string | null;
    switch (c) {
      case '@method': v = request.method.toUpperCase(); break;
      case '@target-uri': v = request.url; break;
      case '@authority': v = (request.headers.get('host') ?? url.host).toLowerCase(); break;
      case '@scheme': v = url.protocol.slice(0, -1); break;
      case '@path': v = url.pathname; break;
      case '@query': v = url.search || '?'; break;
      case '@request-target': v = url.pathname + url.search; break;
      default:
        if (c.startsWith('@')) throw new VerifyError(`unsupported component ${c}`);
        v = request.headers.get(c);
    }
    if (v === null) throw new VerifyError(`signed component ${c} is missing`);
    return `"${c}": ${v}`;
  });
  lines.push(`"@signature-params": ${raw}`);
  if (has('content-digest')) await checkContentDigest(request.headers.get('content-digest')!, body);

  const alg = params.alg ?? 'rsa-v1_5-sha256';
  const signature = b64ToBytes(sigValue.slice(1, -1));
  const base = lines.join('\n');
  if (alg === 'rsa-v1_5-sha256') {
    return verifyWithKey(env, params.keyid, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, 'RSASSA-PKCS1-v1_5', signature, base);
  }
  if (alg === 'rsa-pss-sha512') {
    return verifyWithKey(env, params.keyid, { name: 'RSA-PSS', hash: 'SHA-512' }, { name: 'RSA-PSS', saltLength: 64 }, signature, base);
  }
  throw new VerifyError(`unsupported alg ${alg}`);
}

async function checkContentDigest(header: string, body: string): Promise<void> {
  const digests = parseDictionary(header);
  const bytes = enc.encode(body);
  for (const [alg, hashName] of [['sha-512', 'SHA-512'], ['sha-256', 'SHA-256']] as const) {
    const v = digests.get(alg);
    if (v === undefined) continue;
    const expected = `:${bytesToB64(await crypto.subtle.digest(hashName, bytes))}:`;
    if (v !== expected) throw new VerifyError('Content-Digest does not match body');
    return;
  }
  throw new VerifyError('Content-Digest has no sha-256 or sha-512');
}

// ------------------------------------------- RFC 8941 structured fields (subset)

// Split on `sep` outside quoted strings and parentheses.
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === sep && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.map((x) => x.trim()).filter(Boolean);
}

// A dictionary header as label -> raw member value (not further parsed).
export function parseDictionary(s: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const member of splitTop(s, ',')) {
    const i = member.indexOf('=');
    if (i > 0) out.set(member.slice(0, i).trim(), member.slice(i + 1).trim());
  }
  return out;
}

function unquote(s: string): string {
  return s.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

type Bare = string | number | boolean;

function parseBare(s: string): Bare {
  if (s.startsWith('"')) return unquote(s);
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s === '?1') return true;
  if (s === '?0') return false;
  return s;
}

// `("@method" "content-digest");created=1;keyid="…"` -> components and params.
// Component parameters (`"x";sf`) aren't needed by any Fediverse sender and are
// rejected rather than mis-handled.
export function parseInnerList(s: string): { components: string[]; params: Record<string, any> } {
  let close = -1;
  let quoted = false;
  for (let i = 1; i < s.length && close < 0; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ')') close = i;
  }
  if (!s.startsWith('(') || close < 0) throw new VerifyError('malformed Signature-Input');
  const items = s.slice(1, close).trim();
  const components: string[] = [];
  for (const m of items.matchAll(/"((?:[^"\\]|\\.)*)"(;[^\s]*)?|\S+/g)) {
    if (m[1] === undefined) throw new VerifyError(`malformed component ${m[0]}`);
    if (m[2]) throw new VerifyError(`unsupported component parameters ${m[0]}`);
    components.push(m[1].toLowerCase());
  }
  const params: Record<string, Bare> = {};
  for (const p of splitTop(s.slice(close + 1), ';')) {
    const i = p.indexOf('=');
    if (i < 0) params[p] = true;
    else params[p.slice(0, i)] = parseBare(p.slice(i + 1));
  }
  return { components, params };
}
