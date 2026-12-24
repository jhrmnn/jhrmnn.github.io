// A small fake Fediverse for the Worker tests: our own static files, a remote
// server with one actor (alice), and outbound fetches routed to it.

import { env as testEnv } from 'cloudflare:test';
import { vi } from 'vitest';
import { clearKeyCache } from '../httpsig';
import { bytesToB64, bytesToB64url } from '../keys';
import { run } from '../sender';
import { ACTOR_PATH, type Env, type Json } from '../types';

export const SELF = 'https://ap.hrmnn.net/janh/actor';
export const ALICE = 'https://remote.example/users/alice';
export const ALICE_KEY = `${ALICE}#main-key`;
export const ALICE_INBOX = `${ALICE}/inbox`;
export const REMOTE_SHARED_INBOX = 'https://remote.example/inbox';
export const DID = 'did:web:jan.hrmnn.net';
export const PDS = 'https://jan.hrmnn.net';
export const APP_PASSWORD = 'abcd-efgh-ijkl-mnop';
export const CI_RUN = '123';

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
  extra: { title?: string; updated?: string; published?: string; version?: number } = {},
): Post {
  const url = `https://hrmnn.net/notes/${slug}/`;
  const noteId = `https://ap.hrmnn.net/janh/notes/${slug}${extra.version ? `-v${extra.version}` : ''}`;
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

// Stands in for a content id: the same contents, the same id.
export function cidOf(value: unknown): string {
  return `cid-${JSON.stringify(value)}`;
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
  // The Bluesky account's server: its records by collection and key, the write
  // methods called, text it refuses, and whether it's down. `reactions` is what
  // Bluesky itself counts, by the post's key; `hidden` posts it doesn't have.
  bluesky = {
    posts: new Map<string, Json>(),
    links: new Map<string, Json>(),
    likes: new Map<string, Json>(),
    profile: new Map<string, Json>(),
    calls: [] as string[],
    refuse: '',
    down: false,
    busy: false, // its server is waiting for us, so a request there gets a 523
    reactions: new Map<string, Json>(),
    hidden: new Set<string>(),
  };
  // Replies to them on Bluesky, as in a thread: by URI, `liked` if we like them.
  replies = new Map<string, Json>();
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
      // Runs right away. The real one is tested in sender.test.ts.
      SENDER: {
        getByName: () => ({
          wake: async () => void (await run(this.env)),
          deployed: async (ciRun: string) => ciRun === CI_RUN && !!(await run(this.env)),
        }),
      } as unknown as Env['SENDER'],
      VERSION: { id: 'v', tag: CI_RUN, timestamp: '' },
      BLUESKY_DID: DID,
      BLUESKY_PDS: PDS,
      CREATE_GAP_MS: '0',
    };
    this.site.set(ACTOR_PATH, selfActor(self.publicPem));
    this.site.set('/janh/pic.png', { picture: 1 });
    this.setPosts([]);
    this.setProfile();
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

  // The profile of a deploy (personal.py).
  setProfile(extra: Json = {}): void {
    this.site.set('/profile.json', {
      name: 'Jan Hermann',
      pronouns: 'he/him',
      bio: 'Notes. Work: @hrmnn.net',
      links: ['https://hrmnn.net/notes/'],
      picture: { path: '/janh/pic.png', cid: cidOf(this.site.get('/janh/pic.png')), type: 'image/png', size: 2 },
      pinned: null,
      ...extra,
    });
  }

  records(collection: string | null): Map<string, Json> {
    const { posts, links, likes, profile } = this.bluesky;
    const all: Record<string, Map<string, Json>> = {
      'app.bsky.feed.post': posts,
      'app.bsky.actor.link': links,
      'app.bsky.feed.like': likes,
      'app.bsky.actor.profile': profile,
    };
    return all[collection ?? ''];
  }

  // com.atproto.repo.listRecords, two to a page.
  listRecords(url: URL): Response {
    if (this.bluesky.busy) return new Response(null, { status: 523 });
    if (this.bluesky.down) return new Response(null, { status: 503 });
    if (url.searchParams.get('repo') !== DID) return new Response(null, { status: 404 });
    const collection = url.searchParams.get('collection');
    const records = this.records(collection);
    const keys = [...records.keys()].sort().reverse();
    const page = keys.filter((k) => k < (url.searchParams.get('cursor') ?? '~')).slice(0, 2);
    return Response.json({
      records: page.map((k) => ({ uri: `at://${DID}/${collection}/${k}`, cid: cidOf(records.get(k)), value: records.get(k) })),
      ...(page.length === 2 ? { cursor: page[1] } : {}),
    });
  }

  // Bluesky's own API: what it shows of the account.
  appview(url: URL): Response {
    if (this.bluesky.down) return new Response(null, { status: 503 });
    const repliesTo = (uri: string) => [...this.replies.values()].filter((r) => r.record.reply.parent.uri === uri);
    if (url.pathname.endsWith('getPostThread')) {
      const replies = repliesTo(url.searchParams.get('uri')!)
        .filter((r) => !r.leftOut)
        .map(({ liked, ...post }) => ({ post, threadContext: liked ? { rootAuthorLike: `at://${DID}/app.bsky.feed.like/${liked}` } : {} }));
      return Response.json({ thread: { replies: [...replies, { notFound: true }] } });
    }
    if (url.pathname.endsWith('getPosts')) {
      const found = url.searchParams.getAll('uris').flatMap((uri) => {
        if (this.replies.has(uri)) return [this.replies.get(uri)];
        const key = uri.split('/').pop()!;
        const value = this.bluesky.posts.get(key);
        return value && !this.bluesky.hidden.has(key) ? [{ uri, cid: cidOf(value), likeCount: 0, replyCount: repliesTo(uri).length, ...this.bluesky.reactions.get(key) }] : [];
      });
      return Response.json({ posts: found });
    }
    const profile = this.bluesky.profile.get('self') ?? {};
    return Response.json({
      displayName: profile.displayName,
      description: profile.description,
      pronouns: profile.pronouns,
      avatar: `https://cdn.bsky.app/img/avatar/plain/${DID}/${profile.avatar?.ref.$link}`,
      links: profile.links?.map((l: Json) => ({ ...l, url: 'x' })),
      pinnedPost: profile.pinnedPost,
    });
  }

  async pds(req: Request): Promise<Response> {
    const method = new URL(req.url).pathname.replace('/xrpc/', '');
    this.bluesky.calls.push(method);
    const body: Json = JSON.parse(new TextDecoder().decode(await req.arrayBuffer()));
    if (method === 'com.atproto.server.createSession') {
      return body.password === APP_PASSWORD
        ? Response.json({ did: DID, accessJwt: 'token' })
        : Response.json({ error: 'AuthenticationRequired' }, { status: 401 });
    }
    if (req.headers.get('authorization') !== 'Bearer token') return new Response(null, { status: 401 });
    if (method === 'com.atproto.repo.uploadBlob') {
      // Files are JSON here, like the rest of the fake site.
      return Response.json({ blob: { $type: 'blob', ref: { $link: cidOf(body) }, mimeType: 'image/png', size: 2 } });
    }
    const records = this.records(body.collection);
    if (method === 'com.atproto.repo.deleteRecord') {
      records.delete(body.rkey);
      return Response.json({});
    }
    if (this.bluesky.refuse && body.record.text?.includes(this.bluesky.refuse)) {
      return Response.json({ error: 'InvalidRecord' }, { status: 400 });
    }
    records.set(body.rkey, body.record);
    return Response.json({ uri: `at://${body.repo}/${body.collection}/${body.rkey}`, cid: cidOf(body.record) });
  }

  install(): void {
    clearKeyCache();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init as RequestInit);
      if (req.method === 'POST') {
        if (req.url.startsWith(PDS)) return this.pds(req);
        const raw = await req.text();
        this.sent.push({ url: req.url, headers: req.headers, raw, body: JSON.parse(raw) });
        return new Response(null, { status: this.inboxStatus(req.url) });
      }
      if (req.url.startsWith(PDS)) return this.listRecords(new URL(req.url));
      if (req.url.startsWith('https://public.api.bsky.app/')) return this.appview(new URL(req.url));
      const doc = this.remote.get(req.url);
      if (!doc) return new Response('Not found', { status: 404 });
      return doc.body ? Response.json(doc.body, { status: doc.status }) : new Response(null, { status: doc.status });
    });
  }
}

// Cloudflare Access: set it up with this key, and sign in.
export const TEAM = 'jan.cloudflareaccess.com';
export const AUD = 'a'.repeat(64);

export async function letIn(world: World, keys: KeyPair): Promise<void> {
  world.env.ACCESS_TEAM_DOMAIN = TEAM;
  world.env.ACCESS_AUD = AUD;
  const jwk = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as JsonWebKey;
  world.remote.set(`https://${TEAM}/cdn-cgi/access/certs`, { status: 200, body: { keys: [{ ...jwk, kid: 'k1' }] } });
}

export function accessToken(keys: KeyPair, claims: Json = {}, key = keys.privateKey): Promise<string> {
  return signToken({ iss: `https://${TEAM}`, aud: [AUD], ...claims }, key);
}

export async function signToken(claims: Json, key: CryptoKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const body = { exp: now + 60, nbf: now, ...claims };
  const part = (x: Json) => bytesToB64url(new TextEncoder().encode(JSON.stringify(x)));
  const signed = `${part({ alg: 'RS256', kid: 'k1' })}.${part(body)}`;
  return `${signed}.${bytesToB64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signed)))}`;
}

export async function resetDb(): Promise<void> {
  await testEnv.DB.batch(
    ['followers', 'published', 'sent', 'activities', 'deliveries', 'seen', 'meta', 'posts', 'quotes', 'subscriptions'].map((t) =>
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
