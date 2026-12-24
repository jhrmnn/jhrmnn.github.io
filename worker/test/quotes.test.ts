import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import type { Json } from '../types';
import { ALICE, ALICE_INBOX, ALICE_KEY, KeyPair, SELF, World, cavageRequest, post, resetDb, rows, rsaKeyPair, verifyOutbound } from './helpers';

const NOTE = post('2026-12-01-first', '<p>First');
const QUOTE = `${ALICE}/statuses/1`;

let selfKeys: KeyPair;
let aliceKeys: KeyPair;
let world: World;

beforeAll(async () => {
  [selfKeys, aliceKeys] = await Promise.all([rsaKeyPair(), rsaKeyPair()]);
});

beforeEach(async () => {
  await resetDb();
  world = new World(selfKeys, aliceKeys);
  world.setPosts([NOTE]);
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

async function receive(activity: Json): Promise<void> {
  const res = await call(await cavageRequest(aliceKeys.privateKey, ALICE_KEY, { actor: ALICE, ...activity }));
  expect(res.status).toBe(202);
}

// As Mastodon sends it, with the quoting post included.
const quoteRequest = (extra: Json = {}): Json => ({
  '@context': ['https://www.w3.org/ns/activitystreams', { QuoteRequest: 'https://w3id.org/fep/044f#QuoteRequest' }],
  id: `${ALICE}/quote_requests/${crypto.randomUUID()}`,
  type: 'QuoteRequest',
  object: NOTE.note.id,
  instrument: { id: QUOTE, type: 'Note', attributedTo: ALICE, content: '<p>Look', quote: NOTE.note.id },
  ...extra,
});

describe('a quote of a note', () => {
  it('is approved, and the approval can be checked', async () => {
    const request = quoteRequest();
    await receive(request);
    expect(world.sent).toHaveLength(1);
    const [accept] = world.sent;
    expect(accept.url).toBe(ALICE_INBOX);
    expect(accept.body).toMatchObject({ type: 'Accept', actor: SELF, object: { id: request.id, type: 'QuoteRequest', instrument: QUOTE } });
    expect(await verifyOutbound(accept, selfKeys.publicKey)).toBe(true);

    const res = await call(new Request(accept.body.result));
    expect(res.headers.get('content-type')).toBe('application/activity+json');
    expect(await res.json()).toMatchObject({
      id: accept.body.result,
      type: 'QuoteAuthorization',
      attributedTo: SELF,
      interactingObject: QUOTE,
      interactionTarget: NOTE.note.id,
    });
  });

  it('keeps its approval when asked for again', async () => {
    await receive(quoteRequest());
    await receive(quoteRequest({ instrument: QUOTE })); // by reference
    expect(world.sent).toHaveLength(2);
    expect(world.sent[1].body.result).toBe(world.sent[0].body.result);
  });

  it('loses it when deleted, or with its author', async () => {
    await receive(quoteRequest());
    await receive({ id: `${QUOTE}#delete`, type: 'Delete', object: { id: QUOTE, type: 'Tombstone' } });
    expect((await call(new Request(world.sent[0].body.result))).status).toBe(404);
    await receive(quoteRequest());
    await receive({ id: `${ALICE}#delete`, type: 'Delete', object: ALICE });
    expect(await rows('SELECT * FROM quotes')).toEqual([]);
  });

  it.each([
    ['of something else', { object: 'https://ap.hrmnn.net/janh/notes/none' }],
    ['by someone else', { instrument: { id: QUOTE, type: 'Note', attributedTo: 'https://remote.example/users/bob' } }],
    ['on another server', { instrument: 'https://evil.example/1' }],
    ['that is missing', { instrument: undefined }],
  ])('is ignored if %s', async (_, extra) => {
    await receive(quoteRequest(extra));
    expect(world.sent).toEqual([]);
    expect(await rows('SELECT * FROM quotes')).toEqual([]);
  });
});
