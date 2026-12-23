import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { blueskyPost, recordKey, syncBluesky } from '../bluesky';
import { runSync } from '../github';
import { ALICE, APP_PASSWORD, KeyPair, REMOTE_SHARED_INBOX, World, post, resetDb, rows, rsaKeyPair } from './helpers';

const NOW = new Date('2026-12-24T12:00:00Z');
const count = (text: string) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].length;

let keys: KeyPair;
let world: World;

beforeAll(async () => {
  keys = await rsaKeyPair();
});

beforeEach(async () => {
  await resetDb();
  world = new World(keys, keys);
  world.env.BLUESKY_APP_PASSWORD = APP_PASSWORD;
  world.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the post for a note', () => {
  const of = (html: string, extra = {}) => blueskyPost(post('2026-12-20-x', html, extra).record, NOW);

  it('is the whole text when it fits', () => {
    expect(of('<p>Short.')).toEqual({
      $type: 'app.bsky.feed.post',
      text: 'Short.',
      langs: ['en'],
      createdAt: '2026-12-24T12:00:00.000Z',
    });
    expect(of('<p>Text', { title: 'Title' }).text).toBe('Title\n\nText');
  });

  it('counts graphemes, not UTF-16 units', () => {
    expect(of('👩‍🚀'.repeat(300))).not.toHaveProperty('embed');
    expect(of('é'.repeat(300))).not.toHaveProperty('embed');
  });

  it('is an excerpt cut between words, with a card, when it does not fit', () => {
    const { text, embed } = of('<p>' + 'word, '.repeat(100));
    expect(count(text)).toBeLessThanOrEqual(300);
    expect(text).toMatch(/word, word…$/);
    expect(embed.external).toEqual({ uri: 'https://hrmnn.net/notes/2026-12-20-x/', title: 'Read the full note', description: '' });
  });

  it('still cuts a text without spaces', () => {
    const { text } = of('x'.repeat(400));
    expect(count(text)).toBe(300);
    expect(text.endsWith('x…')).toBe(true);
  });

  it('titles the card of a long titled note', () => {
    const { text, embed } = of('<p>' + 'word '.repeat(100), { title: 'Title' });
    expect(text.startsWith('word')).toBe(true);
    expect(embed.external).toMatchObject({ title: 'Title', description: 'Read the full note' });
  });

  it('adds the card to a short note whose links would be lost', () => {
    const { text, embed } = of('<p>See <a href="https://example.com">this</a>.');
    expect(text).toBe('See this.');
    expect(embed.external.uri).toBe('https://hrmnn.net/notes/2026-12-20-x/');
  });

  it('has a valid, stable key of its own', async () => {
    const [a, again, b] = await Promise.all(['a', 'a', 'b'].map((s) => recordKey(post(s, '').record)));
    expect(a).toMatch(/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
    expect(again).toBe(a);
    expect(b).not.toBe(a);
  });
});

describe('posting', () => {
  const old = post('2026-12-01-old', '<p>Old');
  const new1 = post('2026-12-02-new', '<p>New one');
  const new2 = post('2026-12-03-newer', '<p>New two');
  const texts = () => [...world.bluesky.posts.values()].map((p) => p.text);

  beforeEach(async () => {
    world.setPosts([old]);
    expect(await syncBluesky(world.env)).toEqual({ baseline: 1, posted: 0, deleted: 0, waiting: 0 });
  });

  it('leaves the archive alone and does not log in without a reason', async () => {
    expect(await syncBluesky(world.env)).toEqual({ posted: 0, deleted: 0, waiting: 0 });
    expect(world.bluesky.calls).toEqual([]);
  });

  it('posts new notes once, oldest first', async () => {
    world.setPosts([new2, new1, old]);
    expect(await syncBluesky(world.env)).toEqual({ posted: 2, deleted: 0, waiting: 0 });
    expect(await syncBluesky(world.env)).toEqual({ posted: 0, deleted: 0, waiting: 0 });
    expect(texts()).toEqual(['New one', 'New two']);
  });

  it('ignores edits', async () => {
    world.setPosts([post('2026-12-01-old', '<p>Old, edited', { updated: '2026-12-05T10:00:00+01:00' })]);
    expect(await syncBluesky(world.env)).toEqual({ posted: 0, deleted: 0, waiting: 0 });
  });

  it('deletes the post of a removed note', async () => {
    world.setPosts([new1, old]);
    await syncBluesky(world.env);
    world.setPosts([old]);
    expect(await syncBluesky(world.env)).toEqual({ posted: 0, deleted: 1, waiting: 0 });
    expect(texts()).toEqual([]);
    expect(await syncBluesky(world.env)).toEqual({ posted: 0, deleted: 0, waiting: 0 });
  });

  it('has nothing to delete for a removed note from before the baseline', async () => {
    world.setPosts([]);
    expect(await syncBluesky(world.env)).toEqual({ posted: 0, deleted: 0, waiting: 0 });
    expect(world.bluesky.calls).not.toContain('com.atproto.repo.deleteRecord');
  });

  it('keeps new notes waiting until there is an app password', async () => {
    delete world.env.BLUESKY_APP_PASSWORD;
    world.setPosts([new1, old]);
    expect(await syncBluesky(world.env)).toEqual({ posted: 0, deleted: 0, waiting: 1 });
    expect(world.bluesky.calls).toEqual([]);
    world.env.BLUESKY_APP_PASSWORD = `${APP_PASSWORD}\n`;
    expect(await syncBluesky(world.env)).toEqual({ posted: 1, deleted: 0, waiting: 0 });
  });

  it('retries a refused note without holding up the others', async () => {
    world.bluesky.refuse = 'one';
    world.setPosts([new2, new1, old]);
    expect(await syncBluesky(world.env)).toEqual({ posted: 1, deleted: 0, waiting: 1 });
    world.bluesky.refuse = '';
    expect(await syncBluesky(world.env)).toEqual({ posted: 1, deleted: 0, waiting: 0 });
    expect(texts().sort()).toEqual(['New one', 'New two']);
  });

  it('does not duplicate a post whose success was not recorded', async () => {
    world.setPosts([new1, old]);
    await syncBluesky(world.env);
    await world.env.DB.prepare("DELETE FROM published WHERE channel = 'atproto' AND id = ?1").bind(new1.record.id).run();
    expect(await syncBluesky(world.env)).toEqual({ posted: 1, deleted: 0, waiting: 0 });
    expect(texts()).toEqual(['New one']);
  });

  it('does not affect the Fediverse when it fails', async () => {
    await runSync(world.env);
    await world.env.DB.prepare('INSERT INTO followers (actor, inbox, since) VALUES (?1, ?2, 0)').bind(ALICE, REMOTE_SHARED_INBOX).run();
    world.env.BLUESKY_APP_PASSWORD = 'wrong';
    world.setPosts([new1, old]);
    await runSync(world.env);
    expect(world.sent.map((s) => s.body.type)).toEqual(['Create']);
    expect(await rows("SELECT id FROM published WHERE channel = 'atproto' AND ref != ''")).toEqual([]);
  });
});
