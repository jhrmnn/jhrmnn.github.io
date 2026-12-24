import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordKey } from '../bluesky';
import { blueskyText, collectBluesky, likesChanged } from '../comments';
import { deliverDue } from '../delivery';
import worker, { BlueskyLikes } from '../index';
import { htmlToText } from '../posts';
import type { Json } from '../types';
import {
  ALICE,
  ALICE_INBOX,
  ALICE_KEY,
  DID,
  KeyPair,
  SELF,
  World,
  accessToken as signIn,
  cavageRequest,
  letIn,
  post,
  resetDb,
  rows,
  rsaKeyPair,
  verifyOutbound,
} from './helpers';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const REVIEW = 'https://ap.hrmnn.net/review';
const NOTE = post('2026-12-01-first', '<p>First', { title: 'First' });
const REPLY = `${ALICE}/statuses/1`;

let selfKeys: KeyPair;
let aliceKeys: KeyPair;
let accessKeys: KeyPair;
let world: World;

beforeAll(async () => {
  [selfKeys, aliceKeys, accessKeys] = await Promise.all([rsaKeyPair(), rsaKeyPair(), rsaKeyPair()]);
});

beforeEach(async () => {
  await resetDb();
  world = new World(selfKeys, aliceKeys);
  world.setPosts([NOTE]);
  await letIn(world, accessKeys);
  world.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function call(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, world.env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const reply = (extra: Json = {}): Json => ({
  id: REPLY,
  type: 'Note',
  attributedTo: ALICE,
  inReplyTo: NOTE.note.id,
  url: 'https://remote.example/@alice/1',
  content: '<p><span class="h-card"><a href="https://ap.hrmnn.net/" class="u-url mention">@<span>janh</span></a></span> Nice &amp; short</p>',
  published: '2026-12-02T10:00:00Z',
  to: [PUBLIC],
  cc: [],
  ...extra,
});

let n = 0;
async function deliver(type: string, object: unknown): Promise<void> {
  const activity = { id: `${ALICE}#${type}/${n++}`, type, actor: ALICE, object };
  expect((await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, activity))).status).toBe(202);
}

const accessToken = (claims: Json = {}, key?: CryptoKey) => signIn(accessKeys, claims, key);

async function getReview(token?: string): Promise<Response> {
  token ??= await accessToken();
  return call(new Request(REVIEW, { headers: { 'cf-access-jwt-assertion': token } }));
}

async function like(id: string, on = true, opts: { version?: number; origin?: string } = {}): Promise<Response> {
  const [row] = await rows<{ changed_at: number }>(`SELECT changed_at FROM posts WHERE id = '${id}'`);
  return call(new Request(REVIEW, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'cf-access-jwt-assertion': await accessToken(), origin: opts.origin ?? 'https://ap.hrmnn.net' },
    body: new URLSearchParams({ id, like: on ? '1' : '0', version: String(opts.version ?? row.changed_at) }),
  }));
}

async function shown(): Promise<Json[]> {
  const res = await call(new Request('https://ap.hrmnn.net/janh/comments/2026-12-01-first'));
  expect(res.headers.get('access-control-allow-origin')).toBe('*');
  return (await res.json<{ comments: Json[] }>()).comments;
}

const stored = () => rows('SELECT id, liked FROM posts ORDER BY id');

describe('replies from the Fediverse', () => {
  it('are shown once liked, which sends the author a signed Like', async () => {
    await deliver('Create', reply());
    expect(await stored()).toEqual([{ id: REPLY, liked: 0 }]);
    expect(await shown()).toEqual([]);
    expect((await like(REPLY)).status).toBe(303);
    expect(await shown()).toEqual([{
      source: 'fediverse',
      name: 'Alice',
      handle: '@alice@remote.example',
      url: 'https://remote.example/@alice/1',
      text: 'Nice & short',
      published: '2026-12-02T10:00:00.000Z',
    }]);
    expect(world.sent).toHaveLength(1);
    expect(world.sent[0].url).toBe(ALICE_INBOX);
    expect(world.sent[0].body).toMatchObject({ type: 'Like', actor: SELF, object: REPLY });
    expect(await verifyOutbound(world.sent[0], selfKeys.publicKey)).toBe(true);
  });

  it('are hidden when unliked, which takes the Like back', async () => {
    await deliver('Create', reply());
    await like(REPLY);
    await like(REPLY, false);
    expect(await shown()).toEqual([]);
    const [sent, undo] = world.sent.map((s) => s.body);
    expect(undo).toMatchObject({ type: 'Undo', actor: SELF, object: { id: sent.id, type: 'Like', object: REPLY } });
    // Liking it again is a new Like: servers may remember that the old one is undone.
    await like(REPLY);
    expect(world.sent).toHaveLength(3);
    expect(world.sent[2].body.id).not.toBe(sent.id);
  });

  it('never get a Like that is retried after it was taken back', async () => {
    await deliver('Create', reply());
    world.inboxStatus = () => 503;
    await like(REPLY);
    world.inboxStatus = () => 202;
    await like(REPLY, false);
    await world.env.DB.prepare('UPDATE deliveries SET next_at = 0').run();
    await deliverDue(world.env);
    expect(world.sent.map((s) => s.body.type)).toEqual(['Like', 'Undo']);
  });

  it('count for a note whatever the version of its Fediverse post', async () => {
    const note = `${NOTE.note.id}-v2`;
    world.setPosts([{ record: { ...NOTE.record, _activitypub: { note } }, note: { ...NOTE.note, id: note } }]);
    await deliver('Create', reply({ inReplyTo: note }));
    await like(REPLY);
    expect(await shown()).toHaveLength(1);
  });

  it.each([
    ['a reply to a reply', { inReplyTo: REPLY }],
    ['a post that has nothing to do with us', { inReplyTo: null }],
    ['a private post for someone else', { inReplyTo: null, to: ['https://remote.example/users/bob'] }],
    ['a reply by someone else', { attributedTo: 'https://remote.example/users/bob' }],
    ['a reply on another server', { id: 'https://elsewhere.example/1' }],
  ])('ignores %s', async (_, extra) => {
    await deliver('Create', reply(extra));
    expect(await stored()).toEqual([]);
  });

  it('only links the original on the author’s own server, over https', async () => {
    for (const url of ['javascript:alert(1)', 'https://evil.example/', 'http://remote.example/1']) {
      await resetDb();
      await deliver('Create', reply({ url }));
      expect(await rows('SELECT url FROM posts')).toEqual([{ url: REPLY }]);
    }
  });

  it('are hidden after an edit until confirmed, without a second Like', async () => {
    await deliver('Create', reply());
    await like(REPLY);
    await deliver('Update', reply()); // nothing changed
    expect(await shown()).toHaveLength(1);
    await deliver('Update', reply({ content: '<p>Buy now' }));
    expect(await shown()).toEqual([]);
    expect(await (await getReview()).text()).toContain('Edited since you liked it');
    await like(REPLY);
    expect((await shown())[0].text).toBe('Buy now');
    expect(world.sent).toHaveLength(1);
  });

  it('go when deleted, made private, or with their account', async () => {
    await deliver('Create', reply());
    await deliver('Delete', { id: REPLY, type: 'Tombstone' });
    expect(await stored()).toEqual([]);
    await deliver('Create', reply());
    await like(REPLY);
    expect(await shown()).toHaveLength(1);
    await deliver('Update', reply({ to: [] }));
    expect(await shown()).toEqual([]);
    await deliver('Delete', ALICE);
    expect(await stored()).toEqual([]);
  });

  it('cannot be deleted or changed by someone else', async () => {
    await deliver('Create', reply());
    await world.env.DB.prepare("UPDATE posts SET author = 'https://remote.example/users/bob'").run();
    await deliver('Delete', REPLY);
    await deliver('Update', reply({ content: 'Changed' }));
    expect(await rows('SELECT text FROM posts')).toEqual([{ text: 'Nice & short' }]);
  });
});

describe('text', () => {
  it('of a Fediverse reply keeps paragraphs and writes links out', () => {
    expect(htmlToText('<p>One<br>two</p><p>three</p>')).toBe('One\ntwo\n\nthree');
    expect(htmlToText('<ul><li>a</li><li>b</li></ul>')).toBe('- a\n- b');
    expect(htmlToText(
      '<a href="https://www.example.org/a/long/path"><span class="invisible">https://www.</span><span class="ellipsis">example.org/a/lo</span><span class="invisible">ng/path</span></a>',
    )).toBe('https://www.example.org/a/long/path');
    expect(htmlToText('<a href="https://evil.example/">https://bank.example</a>')).toBe('https://bank.example (https://evil.example/)');
    expect(htmlToText('<a href="javascript:alert(1)">x</a><script>y</script>')).toBe('x');
    expect(htmlToText('&lt;b&gt; &#39;q&#x27; &amp;lt;')).toBe("<b> 'q' &lt;");
  });

  it('of a Bluesky reply has whole links, counted in bytes', () => {
    const text = 'Žluťoučký example.org/lo... kůň';
    const byteStart = new TextEncoder().encode('Žluťoučký ').length;
    const facets = [{
      index: { byteStart, byteEnd: byteStart + 'example.org/lo...'.length },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.org/long' }],
    }];
    expect(blueskyText({ text, facets })).toBe('Žluťoučký https://example.org/long kůň');
    expect(blueskyText({ text: 'plain' })).toBe('plain');
  });
});

describe('replies from Bluesky', () => {
  const BOB = 'did:plc:bob';
  const REPLY_URI = `at://${BOB}/app.bsky.feed.post/r1`;
  let uri: string;

  const bskyReply = (id: string, parent: string, extra: Json = {}): Json => ({
    uri: id,
    author: { did: BOB, handle: 'bob.example', displayName: 'Bob', labels: [] },
    record: { text: 'Hi', createdAt: '2026-12-02T10:00:00Z', reply: { parent: { uri: parent } } },
    ...extra,
  });

  beforeEach(async () => {
    const key = await recordKey(NOTE.record);
    uri = `at://${DID}/app.bsky.feed.post/${key}`;
    world.bluesky.posts.set(key, { text: 'First' });
    world.replies.set(REPLY_URI, bskyReply(REPLY_URI, uri, { liked: '3k1' }));
  });

  it('are collected by their own cron if liked, without replies to replies', async () => {
    const nested = `at://${BOB}/app.bsky.feed.post/r2`;
    const other = `at://${BOB}/app.bsky.feed.post/r3`;
    world.replies.set(nested, bskyReply(nested, REPLY_URI, { liked: '3k1' }));
    world.replies.set(other, bskyReply(other, uri));
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: '30 * * * *' }), world.env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await stored()).toEqual([{ id: REPLY_URI, liked: 1 }]);
    expect(await collectBluesky(world.env)).toEqual({ added: 0, dropped: 0 });
    expect(await shown()).toEqual([{
      source: 'bluesky',
      name: 'Bob',
      handle: '@bob.example',
      url: `https://bsky.app/profile/${BOB}/post/r1`,
      text: 'Hi',
      published: '2026-12-02T10:00:00.000Z',
    }]);
  });

  describe('when the account’s server says the likes changed', () => {
    const likeOf = (subject: string) => ({ subject: { uri: subject, cid: 'x' } });
    // What the server sends along. It can't be asked meanwhile, so nor can it here.
    const changed = async () => {
      const query = new URLSearchParams({ repo: world.env.BLUESKY_DID, collection: 'app.bsky.feed.like' });
      const page = world.listRecords(new URL(`${world.env.BLUESKY_PDS}/xrpc/com.atproto.repo.listRecords?${query}`));
      world.bluesky.busy = true;
      try {
        return await likesChanged(world.env, await page.json());
      } finally {
        world.bluesky.busy = false;
      }
    };

    // Bluesky itself doesn't know of the like yet.
    beforeEach(() => world.replies.set(REPLY_URI, bskyReply(REPLY_URI, uri)));

    it('are shown and hidden right away', async () => {
      world.bluesky.likes.set('3k5', likeOf(REPLY_URI));
      expect(await changed()).toEqual({ added: 1, dropped: 0 });
      expect(await shown()).toHaveLength(1);
      expect(await changed()).toEqual({ added: 0, dropped: 0 });
      world.bluesky.likes.delete('3k5');
      expect(await changed()).toEqual({ added: 0, dropped: 1 });
      expect(await shown()).toEqual([]);
    });

    it('are told apart from everything else that gets liked', async () => {
      const elsewhere = `at://${BOB}/app.bsky.feed.post/r9`;
      const nested = `at://${BOB}/app.bsky.feed.post/r2`;
      world.replies.set(elsewhere, bskyReply(elsewhere, 'at://did:plc:carol/app.bsky.feed.post/p'));
      world.replies.set(nested, bskyReply(nested, REPLY_URI));
      world.bluesky.likes.set('3k5', likeOf(elsewhere));
      world.bluesky.likes.set('3k6', likeOf(nested));
      expect(await changed()).toEqual({ added: 0, dropped: 0 });
    });

    it('stay if the like is just older than the ones looked at', async () => {
      world.bluesky.likes.set('3k5', likeOf(REPLY_URI));
      await changed();
      for (const key of ['3k6', '3k7']) world.bluesky.likes.set(key, likeOf(`at://${BOB}/app.bsky.feed.post/${key}`));
      expect(await changed()).toEqual({ added: 0, dropped: 0 }); // the test server has two to a page
    });

    it('is something only that server can say', () => {
      // An entrypoint for other Workers of the account, without an address of its own.
      expect(BlueskyLikes.prototype).not.toHaveProperty('fetch');
    });
  });

  it('go when no longer liked', async () => {
    await collectBluesky(world.env);
    world.replies.set(REPLY_URI, bskyReply(REPLY_URI, uri));
    expect(await collectBluesky(world.env)).toEqual({ added: 0, dropped: 1 });
    expect(await shown()).toEqual([]);
  });

  it('are left out if the author hides from people who are not signed in', async () => {
    const author = { did: BOB, handle: 'bob.example', labels: [{ val: '!no-unauthenticated' }] };
    await collectBluesky(world.env);
    world.replies.set(REPLY_URI, bskyReply(REPLY_URI, uri, { author, liked: true }));
    expect(await collectBluesky(world.env)).toEqual({ added: 0, dropped: 1 });
  });

  it('go when deleted there, but not when merely left out of the thread', async () => {
    await collectBluesky(world.env);
    world.replies.set(REPLY_URI, bskyReply(REPLY_URI, uri, { liked: '3k1', leftOut: true }));
    expect(await collectBluesky(world.env)).toEqual({ added: 0, dropped: 0 });
    world.replies.delete(REPLY_URI);
    expect(await collectBluesky(world.env)).toEqual({ added: 0, dropped: 1 });
  });

  it('stay as they are while Bluesky is down', async () => {
    await collectBluesky(world.env);
    world.bluesky.down = true;
    await expect(collectBluesky(world.env)).rejects.toThrow();
    expect(await shown()).toHaveLength(1);
  });
});

describe('the page for liking', () => {
  beforeEach(() => deliver('Create', reply({ content: '<p>&lt;script&gt;alert(1)&lt;/script&gt;' })));

  it('shows the replies, escaped', async () => {
    const res = await getReview();
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('&lt;script&gt;alert(1)');
    expect(page).not.toContain('<script>');
  });

  it('is closed without a valid sign-in', async () => {
    expect((await call(new Request(REVIEW))).status).toBe(403);
    expect((await getReview('garbage')).status).toBe(403);
    expect((await getReview(await accessToken({}, aliceKeys.privateKey))).status).toBe(403);
    expect((await getReview(await accessToken({ aud: ['other'] }))).status).toBe(403);
    expect((await getReview(await accessToken({ iss: 'https://evil.cloudflareaccess.com' }))).status).toBe(403);
    expect((await getReview(await accessToken({ exp: 1 }))).status).toBe(403);
    delete world.env.ACCESS_AUD;
    expect((await getReview()).status).toBe(403);
  });

  it('refuses a form sent from another site', async () => {
    expect((await like(REPLY, true, { origin: 'https://evil.example' })).status).toBe(403);
    expect(await shown()).toEqual([]);
  });

  it('does not like a version that was edited in the meantime', async () => {
    await like(REPLY, true, { version: 1 });
    expect(await stored()).toEqual([{ id: REPLY, liked: 0 }]);
    expect(world.sent).toEqual([]);
  });
});

describe('posts of any kind', () => {
  const ID = `${ALICE}/statuses/9`;
  const FOLLOWERS = `${ALICE}/followers`;
  const mention = { type: 'Mention', href: SELF, name: '@janh@hrmnn.net' };
  const message = (extra: Json = {}) => reply({ id: ID, url: undefined, inReplyTo: null, content: '<p>@janh Psst &lt;b&gt;', to: [SELF], tag: [mention], ...extra });
  const list = async (query = '') => (await call(new Request(REVIEW + query, { headers: { 'cf-access-jwt-assertion': await accessToken() } }))).text();
  const facts = async () => (await list()).match(/<p class="facts">(.*)<\/p>/)?.[1].replace(/<[^>]*>/g, '');
  const archive = async (on = true, version?: number, query = '') => {
    const [row] = await rows<{ changed_at: number }>(`SELECT changed_at FROM posts WHERE id = '${ID}'`);
    return call(new Request(REVIEW + query, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'cf-access-jwt-assertion': await accessToken(), origin: 'https://ap.hrmnn.net' },
      body: new URLSearchParams({ id: ID, archive: on ? '1' : '0', version: String(version ?? row.changed_at) }),
    }));
  };

  beforeEach(() => {
    const alice = world.remote.get(ALICE)!;
    world.remote.set(ALICE, { ...alice, body: { ...alice.body, followers: FOLLOWERS } });
  });

  it.each([
    ['only you · mentions you', {}],
    ['only you and 2 others · mentions you', { to: [SELF, 'https://a.example/1'], cc: ['https://a.example/2'] }],
    ['followers only · replies to First', { inReplyTo: NOTE.note.id, to: [FOLLOWERS], tag: [] }],
    ['public · mentions you', { to: [PUBLIC], cc: [SELF, FOLLOWERS] }],
    ['public · mentions you', { to: PUBLIC, tag: mention }],
    ['public · replies to another post · mentions you', { inReplyTo: REPLY, to: [PUBLIC] }],
    ['quiet public · replies to First', { inReplyTo: NOTE.note.id, to: [FOLLOWERS], cc: [PUBLIC], tag: [] }],
    ['public · quotes First', { to: [PUBLIC], tag: [], quote: NOTE.note.id }],
    ['public · quotes First', { to: [PUBLIC], tag: [], quoteUrl: NOTE.note.id }],
    ['public · replies to another post · quotes First · mentions you', { to: [PUBLIC], inReplyTo: REPLY, quote: NOTE.note.id }],
  ])('are listed as what they are: %s', async (expected, extra) => {
    await deliver('Create', message(extra));
    expect(await facts()).toBe(expected);
    expect(await list()).toContain('Psst &lt;b&gt;');
  });

  // The rule for the site, tried on every combination, each of them liked.
  it('only show on the site if public and directly replying to a note', async () => {
    const audiences: Record<string, Json> = {
      public: { to: [PUBLIC], cc: [FOLLOWERS, SELF] },
      unlisted: { to: [FOLLOWERS], cc: [PUBLIC, SELF] },
      followers: { to: [FOLLOWERS], cc: [SELF] },
      direct: { to: [SELF], cc: [] },
      nobody: { to: [], cc: [] },
    };
    const parents: Record<string, unknown> = { note: NOTE.note.id, reply: REPLY, none: null };
    const quotes: Record<string, unknown> = { note: NOTE.note.id, none: undefined };
    for (const [a, audience] of Object.entries(audiences)) {
      for (const [p, inReplyTo] of Object.entries(parents)) {
        for (const [q, quote] of Object.entries(quotes)) {
          const name = `${a}-${p}-${q}`;
          const id = `${ALICE}/statuses/${name}`;
          await deliver('Create', message({ ...audience, id, inReplyTo, quote, content: name }));
          const html = (await list()).split('<article>').find((x) => x.includes(`value="${id}"`))!;
          await like(id);
          // The button says so beforehand.
          expect([name, (await shown()).some((c) => c.text === name)]).toEqual([name, html.includes('show on the site')]);
        }
      }
    }
    expect(await rows('SELECT 1 FROM posts WHERE liked = 1')).toHaveLength(30);
    expect((await shown()).map((c) => c.text).sort()).toEqual([
      'public-note-none', 'public-note-note', 'unlisted-note-none', 'unlisted-note-note',
    ]);
  });

  it('have to be liked again if they become public', async () => {
    await deliver('Create', message({ inReplyTo: NOTE.note.id }));
    await like(ID);
    await deliver('Update', message({ inReplyTo: NOTE.note.id, to: [PUBLIC] }));
    expect(await shown()).toEqual([]);
    await like(ID);
    expect(await shown()).toHaveLength(1);
    expect(world.sent.map((s) => s.body.type)).toEqual(['Like']);
  });

  it('are kept as they arrived, up to date', async () => {
    const post = message({ conversation: 'tag:1' });
    await deliver('Create', post);
    await like(ID);
    const raw = async () => JSON.parse((await rows<{ raw: string }>('SELECT raw FROM posts'))[0].raw);
    expect(await raw()).toEqual(JSON.parse(JSON.stringify(post)));
    await deliver('Update', { ...post, quoteAuthorization: 'x' });
    expect(await raw()).toMatchObject({ quoteAuthorization: 'x' });
    expect(await stored()).toEqual([{ id: ID, liked: 1 }]);
  });

  it('do not need text, and link their attachments', async () => {
    const attachment = [{ url: 'https://remote.example/a.png', name: 'A <cat>' }, { url: 'javascript:alert(1)' }, null];
    await deliver('Create', reply({ content: '', attachment }));
    expect(await list()).toContain('<p>Attached: <a href="https://remote.example/a.png" rel="noreferrer">A &lt;cat&gt;</a></p>');
    expect(await list()).toContain('(no text)');
    await like(REPLY);
    expect(await shown()).toEqual([]);
  });

  it('that quote leave out the link meant for servers without quotes', async () => {
    const content = '<p class="quote-inline">RE: <a href="https://hrmnn.net/notes/">x</a></p><p>Good one</p>';
    await deliver('Create', message({ quote: NOTE.note.id, content }));
    expect(await rows('SELECT text, quote FROM posts')).toEqual([{ text: 'Good one', quote: NOTE.record.url }]);
  });

  it('go to the archive and back, unless edited in the meantime', async () => {
    await deliver('Create', message());
    await archive(true, 1);
    expect(await list()).toContain('Psst');
    expect((await archive()).headers.get('location')).toBe(REVIEW);
    expect(await list()).not.toContain('Psst');
    expect(await list('?archived')).toContain('Psst');
    expect((await archive(false, undefined, '?archived')).headers.get('location')).toBe(`${REVIEW}?archived`);
    expect(await list()).toContain('Psst');
    await archive();
    await deliver('Update', message()); // nothing changed
    expect(await list()).not.toContain('Psst');
    await deliver('Update', message({ content: 'Pssst' }));
    expect(await list()).toContain('Pssst');
    expect(world.sent).toEqual([]);
  });

  it('stay on the site when archived, and go for good when deleted by their author', async () => {
    await deliver('Create', message({ inReplyTo: NOTE.note.id, to: [PUBLIC] }));
    await like(ID);
    await archive();
    expect(await shown()).toHaveLength(1);
    await deliver('Delete', ID);
    expect(await stored()).toEqual([]);
    expect(await shown()).toEqual([]);
  });
});
