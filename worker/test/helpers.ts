// A small fake Fediverse for the Worker tests: our own static files, a remote
// server with one actor (alice), and outbound fetches routed to it.

import { env as testEnv } from 'cloudflare:test';
import { vi } from 'vitest';
import { clearKeyCache } from '../httpsig';
import { bytesToB64 } from '../keys';
import { ACTOR_PATH, type Env, type Json } from '../types';

export const SELF = 'https://ap.hrmnn.net/janh/actor';
export const ALICE = 'https://remote.example/users/alice';
export const ALICE_KEY = `${ALICE}#main-key`;
export const ALICE_INBOX = `${ALICE}/inbox`;
export const REMOTE_SHARED_INBOX = 'https://remote.example/inbox';
export const DID = 'did:web:jan.hrmnn.net';
export const PDS = 'https://jan.hrmnn.net';
export const APP_PASSWORD = 'abcd-efgh-ijkl-mnop';
export const APPVIEW = 'https://public.api.bsky.app';
export const WEBHOOK_SECRET = 'test-webhook-secret';

const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

function toPem(der: ArrayBuffer, label: string): string {
  const b64 = bytesToB64(der).replace(/.{64}/g, '$&\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

export async function rsaKeyPair() {
  const pair = (await crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privatePem: toPem((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer, 'PRIVATE KEY'),
    publicPem: toPem((await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer, 'PUBLIC KEY'),
  };
}

export type KeyPair = Awaited<ReturnType<typeof rsaKeyPair>>;

export interface Post {
  record: Json; // the item in feed.json (posts.py)
  note: Json; // /janh/notes/<slug> (activitypub.py)
}

// A post as the build writes it: its neutral record and the Note derived from it.
export function post(
  slug: string,
  contentHtml: string,
  extra: { title?: string; updated?: string; published?: string } = {},
): Post {
  const url = `https://hrmnn.net/notes/${slug}/`;
  const noteId = `https://ap.hrmnn.net/janh/notes/${slug}`;
  const published = extra.published ?? '2026-12-01T10:00:00+01:00';
  const record: Json = {
    id: url,
    url,
    ...(extra.title ? { title: extra.title } : {}),
    content_html: contentHtml,
    content_text: contentHtml.replace(/<[^>]+>/g, ''),
    date_published: published,
    ...(extra.updated ? { date_modified: extra.updated } : {}),
    _activitypub: { note: noteId },
  };
  const note: Json = {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: noteId,
    type: 'Note',
    attributedTo: SELF,
    url,
    content: extra.title ? `<p><strong>${extra.title}</strong></p>\n${contentHtml}` : contentHtml,
    published,
    to: ['https://www.w3.org/ns/activitystreams#Public'],
    cc: ['https://ap.hrmnn.net/janh/followers'],
    ...(extra.updated ? { updated: extra.updated } : {}),
  };
  return { record, note };
}

export function selfActor(publicPem: string, extra: Json = {}): Json {
  return {
    id: SELF,
    type: 'Person',
    preferredUsername: 'janh',
    name: 'Jan Hermann',
    inbox: 'https://ap.hrmnn.net/inbox',
    outbox: 'https://ap.hrmnn.net/janh/outbox',
    followers: 'https://ap.hrmnn.net/janh/followers',
    publicKey: { id: `${SELF}#main-key`, owner: SELF, publicKeyPem: publicPem },
    ...extra,
  };
}

export interface Sent {
  url: string;
  headers: Headers;
  raw: string;
  body: Json;
}

// The world a test runs in. `site` is our deployed static files (mutable, to
// simulate a new deploy); `remote` answers outbound GETs; `inboxStatus`
// decides what remote inboxes reply; `sent` records every outbound POST.
export class World {
  site = new Map<string, Json>();
  remote = new Map<string, { status: number; body?: Json }>();
  inboxStatus = (_url: string): number => 202;
  sent: Sent[] = [];
  // The Bluesky account's server: its posts by key, the write methods called,
  // text it refuses, and whether it's down.
  bluesky = { posts: new Map<string, Json>(), calls: [] as string[], refuse: '', down: false };
  // What Bluesky's public API knows: posts by URI, replies among them.
  appview = new Map<string, Json>();
  env: Env;

  constructor(
    readonly self: KeyPair,
    readonly alice: KeyPair,
  ) {
    this.env = {
      ASSETS: {
        fetch: async (input: RequestInfo | URL) => {
          const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
          const body = this.site.get(path);
          return body ? Response.json(body) : new Response('Not found', { status: 404 });
        },
      } as unknown as Fetcher,
      DB: testEnv.DB,
      AP_PRIVATE_KEY: self.privatePem,
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      BLUESKY_DID: DID,
      BLUESKY_PDS: PDS,
    };
    this.site.set(ACTOR_PATH, selfActor(self.publicPem));
    this.setPosts([]);
    this.remote.set(ALICE, {
      status: 200,
      body: {
        id: ALICE,
        type: 'Person',
        preferredUsername: 'alice',
        name: 'Alice',
        inbox: ALICE_INBOX,
        endpoints: { sharedInbox: REMOTE_SHARED_INBOX },
        publicKey: { id: ALICE_KEY, owner: ALICE, publicKeyPem: alice.publicPem },
      },
    });
  }

  // A deploy with these posts: the feed, and each post's Note.
  setPosts(posts: Post[]): void {
    for (const path of [...this.site.keys()]) {
      if (path.startsWith('/janh/notes/')) this.site.delete(path);
    }
    this.site.set('/feed.json', {
      version: 'https://jsonfeed.org/version/1.1',
      items: posts.map((p) => p.record),
    });
    for (const p of posts) this.site.set(new URL(p.note.id).pathname, p.note);
  }

  // com.atproto.repo.listRecords, two to a page.
  listPosts(url: URL): Response {
    if (this.bluesky.down) return new Response(null, { status: 503 });
    if (url.searchParams.get('repo') !== DID) return new Response(null, { status: 404 });
    const keys = [...this.bluesky.posts.keys()].sort().reverse();
    const page = keys.filter((k) => k < (url.searchParams.get('cursor') ?? '~')).slice(0, 2);
    return Response.json({
      records: page.map((k) => ({ uri: `at://${DID}/app.bsky.feed.post/${k}`, value: this.bluesky.posts.get(k) })),
      ...(page.length === 2 ? { cursor: page[1] } : {}),
    });
  }

  bskyApi(url: URL): Response {
    const view = (uri: string) => {
      const replies = [...this.appview.values()].filter((p) => p.record.reply?.parent.uri === uri);
      return { ...this.appview.get(uri), replyCount: replies.length };
    };
    if (url.pathname.endsWith('getPosts')) {
      const uris = url.searchParams.getAll('uris');
      if (uris.length === 0 || uris.length > 25) return new Response(null, { status: 400 });
      return Response.json({ posts: uris.filter((u) => this.appview.has(u)).map(view) });
    }
    const uri = url.searchParams.get('uri')!;
    const replies = [...this.appview.values()].filter((p) => p.record.reply?.parent.uri === uri && !p.hidden);
    return Response.json({ thread: { post: view(uri), replies: [...replies.map((post) => ({ post })), { notFound: true }] } });
  }

  pds(req: Request, body: Json): Response {
    const method = new URL(req.url).pathname.replace('/xrpc/', '');
    this.bluesky.calls.push(method);
    if (method === 'com.atproto.server.createSession') {
      return body.password === APP_PASSWORD
        ? Response.json({ did: DID, accessJwt: 'token' })
        : Response.json({ error: 'AuthenticationRequired' }, { status: 401 });
    }
    if (req.headers.get('authorization') !== 'Bearer token') return new Response(null, { status: 401 });
    if (method === 'com.atproto.repo.deleteRecord') {
      this.bluesky.posts.delete(body.rkey);
      return Response.json({});
    }
    if (this.bluesky.refuse && body.record.text.includes(this.bluesky.refuse)) {
      return Response.json({ error: 'InvalidRecord' }, { status: 400 });
    }
    this.bluesky.posts.set(body.rkey, body.record);
    return Response.json({ uri: `at://${body.repo}/${body.collection}/${body.rkey}`, cid: 'x' });
  }

  install(): void {
    clearKeyCache();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init as RequestInit);
      if (req.method === 'POST') {
        const raw = await req.text();
        if (req.url.startsWith(PDS)) return this.pds(req, JSON.parse(raw));
        this.sent.push({ url: req.url, headers: req.headers, raw, body: JSON.parse(raw) });
        return new Response(null, { status: this.inboxStatus(req.url) });
      }
      if (req.url.startsWith(PDS)) return this.listPosts(new URL(req.url));
      if (req.url.startsWith(APPVIEW)) return this.bskyApi(new URL(req.url));
      const doc = this.remote.get(req.url);
      if (!doc) return new Response('Not found', { status: 404 });
      return doc.body ? Response.json(doc.body, { status: doc.status }) : new Response(null, { status: doc.status });
    });
  }
}

export async function resetDb(): Promise<void> {
  await testEnv.DB.batch(
    ['followers', 'published', 'activities', 'deliveries', 'seen', 'meta', 'comments'].map((t) =>
      testEnv.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
}

export async function rows<T = Json>(sql: string): Promise<T[]> {
  return (await testEnv.DB.prepare(sql).all<T>()).results;
}

// ------------------------------------------------- signing inbound requests

async function digest(body: string, name: 'SHA-256' | 'SHA-512' = 'SHA-256'): Promise<string> {
  return bytesToB64(await crypto.subtle.digest(name, new TextEncoder().encode(body)));
}

const INBOX_URL = 'https://ap.hrmnn.net/inbox';

// A request to our inbox signed draft-cavage style, as Mastodon sends them.
export async function cavageRequest(
  key: CryptoKey,
  keyId: string,
  activity: Json,
  opts: { date?: Date; headers?: string[]; tamper?: boolean } = {},
): Promise<Request> {
  const body = JSON.stringify(activity);
  const date = (opts.date ?? new Date()).toUTCString();
  const values: Record<string, string> = {
    '(request-target)': 'post /inbox',
    host: 'hrmnn.net',
    date,
    digest: `SHA-256=${await digest(body)}`,
  };
  const names = opts.headers ?? Object.keys(values);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(names.map((n) => `${n}: ${values[n]}`).join('\n')),
  );
  return new Request(INBOX_URL, {
    method: 'POST',
    headers: {
      host: 'hrmnn.net',
      date,
      digest: values.digest,
      'content-type': 'application/activity+json',
      signature: `keyId="${keyId}",algorithm="rsa-sha256",headers="${names.join(' ')}",signature="${bytesToB64(signature)}"`,
    },
    body: opts.tamper ? body.replace('Follow', 'Folloq') : body,
  });
}

// The same, signed per RFC 9421, as Mastodon 4.5+ and Fedify can send them.
export async function rfc9421Request(
  key: CryptoKey,
  keyId: string,
  activity: Json,
  opts: { created?: number } = {},
): Promise<Request> {
  const body = JSON.stringify(activity);
  const contentDigest = `sha-256=:${await digest(body)}:`;
  const created = opts.created ?? Math.floor(Date.now() / 1000);
  const params = `("@method" "@target-uri" "content-digest");created=${created};keyid="${keyId}";alg="rsa-v1_5-sha256"`;
  const base = [
    '"@method": POST',
    `"@target-uri": ${INBOX_URL}`,
    `"content-digest": ${contentDigest}`,
    `"@signature-params": ${params}`,
  ].join('\n');
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(base));
  return new Request(INBOX_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/activity+json',
      'content-digest': contentDigest,
      'signature-input': `sig1=${params}`,
      signature: `sig1=:${bytesToB64(signature)}:`,
    },
    body,
  });
}

// Check one of our outbound requests independently of the Worker's verifier.
export async function verifyOutbound(sent: Sent, publicKey: CryptoKey): Promise<boolean> {
  const params = Object.fromEntries(
    [...sent.headers.get('signature')!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
  );
  const url = new URL(sent.url);
  const lines = params.headers.split(' ').map((n: string) =>
    n === '(request-target)' ? `${n}: post ${url.pathname}` : n === 'host' ? `${n}: ${url.host}` : `${n}: ${sent.headers.get(n)}`,
  );
  if (sent.headers.get('digest') !== `SHA-256=${await digest(sent.raw)}`) return false;
  return crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    publicKey,
    Uint8Array.from(atob(params.signature), (c) => c.charCodeAt(0)),
    new TextEncoder().encode(lines.join('\n')),
  );
}
