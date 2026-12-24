// PEM handling for the actor's RSA signing key and remote actors' public keys.

const RSA_PKCS1_SHA256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

export function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes: ArrayBuffer | Uint8Array): string {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin);
}

// The URL-safe variant, as in JSON Web Tokens.
export const fromB64url = (s: string) => b64ToBytes(s.replace(/-/g, '+').replace(/_/g, '/'));
export const bytesToB64url = (bytes: ArrayBuffer | Uint8Array) =>
  bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function pemBody(pem: string): Uint8Array<ArrayBuffer> {
  const m = pem.match(/-----BEGIN [^-]+-----([\s\S]+?)-----END [^-]+-----/);
  if (!m) throw new Error('not a PEM block');
  return b64ToBytes(m[1]);
}

// The dashboard secret may hold the multi-line PEM or, if pasting multiple
// lines is awkward, base64 of the whole PEM file.
function toPem(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.includes('-----BEGIN')) return trimmed;
  const decoded = atob(trimmed.replace(/\s+/g, ''));
  if (!decoded.includes('-----BEGIN')) {
    throw new Error('AP_PRIVATE_KEY is neither PEM nor base64 of a PEM');
  }
  return decoded;
}

const privateKeys = new Map<string, Promise<CryptoKey>>();

export function getPrivateKey(secret: string): Promise<CryptoKey> {
  let key = privateKeys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('pkcs8', pemBody(toPem(secret)), RSA_PKCS1_SHA256, false, ['sign']);
    privateKeys.set(secret, key);
  }
  return key;
}

// A remote actor's SPKI public key, for the given algorithm.
export function importPublicKey(
  pem: string,
  algorithm: SubtleCryptoImportKeyAlgorithm = RSA_PKCS1_SHA256,
): Promise<CryptoKey> {
  return crypto.subtle.importKey('spki', pemBody(pem), algorithm, false, ['verify']);
}

export async function sha256(data: string | Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
