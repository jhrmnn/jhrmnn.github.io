import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { blueskyPost, readSite, recordKey, syncBluesky } from '../bluesky';
import { runSync } from '../github';
import { sync } from '../sync';
import { verifyBluesky } from '../verify-bluesky';
import { ALICE, APP_PASSWORD, DID, KeyPair, REMOTE_SHARED_INBOX, World, cidOf, post, resetDb, rsaKeyPair } from './helpers';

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
  const of = (html: string, extra = {}) => blueskyPost(post('2026-12-20-x', html, extra).record);

  it('is the whole text when it fits', () => {
    expect(of('<p>Short.')).toEqual({
      $type: 'app.bsky.feed.post',
      text: 'Short.',
      langs: ['en'],
      createdAt: '2026-12-01T09:00:00.000Z',
      hrmnnNoteUrl: 'https://hrmnn.net/notes/2026-12-20-x/',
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

  it('ends an excerpt after a whole sentence when there is a long enough one', () => {
    const a = `${'word '.repeat(30)}end.`; // 154 characters
    expect(of(`<p>${a} Next ${'word '.repeat(60)}`).text).toBe(`${a} […]`);
    expect(of(`<p>${a}\n\nnext ${'word '.repeat(60)}`).text).toBe(`${a} […]`);
    expect(of(`<p>${'word '.repeat(30)}“end.” Next ${'word '.repeat(60)}`).text).toMatch(/“end\.” \[…\]$/);
    // Not after an abbreviation, nor when hardly anything would be left.
    expect(of(`<p>${'word '.repeat(30)}e.g. this ${'word '.repeat(60)}`).text).toMatch(/word…$/);
    expect(of(`<p>Short. Then ${'word '.repeat(80)}`).text).toMatch(/word…$/);
  });

  it('fits the mark into the limit', () => {
    const fits = `${'x'.repeat(295)}.`;
    expect(count(of(`<p>${fits} Next one`).text)).toBe(300);
    expect(of(`<p>x${fits} Next one`).text).not.toContain('[…]');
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
    // The page links the post by a key computed in posts.py (bluesky_key).
    const published = '2026-09-10T22:45:53+02:00';
    expect(await recordKey(post('2026-09-10-agent-virus', '', { published }).record)).toBe('3mv6wawa3gdk3');
  });
});

describe('mirroring', () => {
  const one = post('2024-12-30-one', '<p>Note one', { published: '2024-12-30T00:00:00+01:00' });
  const two = post('2026-12-02-two', '<p>Note two', { published: '2026-12-02T10:00:00+01:00' });
  const three = post('2026-12-03-three', '<p>Note three', { published: '2026-12-03T10:00:00+01:00' });
  const texts = () => [...world.bluesky.posts.values()].map((p) => p.text);
  const idle = { posted: 0, replaced: 0, deleted: 0, profile: 0, kept: 0, waiting: 0 };
  const edited = post('2026-12-02-two', '<p>Note two, edited', { published: '2026-12-02T10:00:00+01:00' });
  const verify = async () => verifyBluesky(world.env, await readSite(async (path) => world.site.get(path) ?? null));

  beforeEach(async () => {
    // Written in the app, so none of our business.
    world.bluesky.posts.set('3zzzzzzzzzzzz', { text: 'By hand', createdAt: '2026-12-10T10:00:00Z' });
    // The profile has its own tests; here, it's in place.
    await syncBluesky(world.env);
    world.bluesky.calls = [];
    world.setPosts([three, two, one]);
  });

  it('posts every note once, oldest first, with its own date', async () => {
    expect(await syncBluesky(world.env)).toEqual({ ...idle, posted: 3 });
    expect(texts()).toEqual(['By hand', 'Note one', 'Note two', 'Note three']);
    expect([...world.bluesky.posts.values()][1].createdAt).toBe('2024-12-29T23:00:00.000Z');

    world.bluesky.calls = [];
    expect(await syncBluesky(world.env)).toEqual(idle);
    expect(world.bluesky.calls).toEqual([]); // not even a login
  });

  it('fills in a post deleted by hand', async () => {
    await syncBluesky(world.env);
    world.bluesky.posts.delete(await recordKey(two.record));
    expect(await syncBluesky(world.env)).toEqual({ ...idle, posted: 1 });
    expect(texts().sort()).toEqual(['By hand', 'Note one', 'Note three', 'Note two']);
  });

  it('replaces the post of an edited note', async () => {
    await syncBluesky(world.env);
    world.setPosts([three, edited, one]);
    world.bluesky.calls = [];
    expect(await syncBluesky(world.env)).toEqual({ ...idle, replaced: 1 });
    // Not written over, which Bluesky would ignore.
    expect(world.bluesky.calls.slice(1)).toEqual(['com.atproto.repo.deleteRecord', 'com.atproto.repo.putRecord']);
    expect(texts().sort()).toEqual(['By hand', 'Note one', 'Note three', 'Note two, edited']);
    expect(await syncBluesky(world.env)).toEqual(idle);
  });

  it('undoes a change made to a post', async () => {
    await syncBluesky(world.env);
    const key = await recordKey(two.record);
    world.bluesky.posts.set(key, { ...world.bluesky.posts.get(key), text: 'Changed' });
    expect(await syncBluesky(world.env)).toEqual({ ...idle, replaced: 1 });
    expect(texts()).not.toContain('Changed');
  });

  it.each(['likeCount', 'replyCount', 'repostCount', 'quoteCount'])('keeps the post of an edited note when it has a %s', async (reaction) => {
    await syncBluesky(world.env);
    world.setPosts([three, edited, one]);
    world.bluesky.reactions.set(await recordKey(two.record), { [reaction]: 1 });
    world.bluesky.calls = [];
    expect(await syncBluesky(world.env)).toEqual({ ...idle, kept: 1 });
    expect(world.bluesky.calls).toEqual([]);
    expect(await verify()).toEqual({ pending: [], stuck: [expect.stringContaining(two.record.url)] });
  });

  it('keeps the post of an edited note when it cannot tell whether it has reactions', async () => {
    await syncBluesky(world.env);
    world.setPosts([three, edited, one]);
    world.bluesky.hidden.add(await recordKey(two.record));
    expect(await syncBluesky(world.env)).toEqual({ ...idle, waiting: 1 });
    expect(texts()).toContain('Note two');
  });

  it('posts an edited note on the next run if replacing it stopped halfway', async () => {
    await syncBluesky(world.env);
    world.setPosts([three, edited, one]);
    world.bluesky.refuse = 'edited';
    expect(await syncBluesky(world.env)).toEqual({ ...idle, waiting: 1 });
    world.bluesky.refuse = '';
    expect(await syncBluesky(world.env)).toEqual({ ...idle, posted: 1 });
    expect(texts()).toContain('Note two, edited');
  });

  it('is verified once everything is there', async () => {
    expect((await verify()).pending).toEqual([one, two, three].map((p) => `not posted: ${p.record.url}`));
    await syncBluesky(world.env);
    expect(await verify()).toEqual({ pending: [], stuck: [] });

    world.bluesky.hidden.add(await recordKey(two.record));
    expect((await verify()).pending).toEqual([expect.stringContaining("doesn't show")]);
  });

  it('recognises a post even if the date of its note has changed', async () => {
    await syncBluesky(world.env);
    world.setPosts([three, post('2026-12-02-two', '<p>Note two', { published: '2026-12-02T00:00:00+01:00' }), one]);
    expect(await syncBluesky(world.env)).toEqual(idle);
  });

  it('deletes the post of a removed note, and nothing else', async () => {
    await syncBluesky(world.env);
    world.setPosts([three, one]);
    expect(await syncBluesky(world.env)).toEqual({ ...idle, deleted: 1 });
    expect(texts()).toEqual(['By hand', 'Note one', 'Note three']);
  });

  it('waits until there is an app password', async () => {
    delete world.env.BLUESKY_APP_PASSWORD;
    expect(await syncBluesky(world.env)).toEqual({ ...idle, waiting: 3 });
    expect(world.bluesky.calls).toEqual([]);
    world.env.BLUESKY_APP_PASSWORD = `${APP_PASSWORD}\n`;
    expect(await syncBluesky(world.env)).toEqual({ ...idle, posted: 3 });
  });

  it('retries a refused note without holding up the others', async () => {
    world.bluesky.refuse = 'two';
    expect(await syncBluesky(world.env)).toEqual({ ...idle, posted: 2, waiting: 1 });
    world.bluesky.refuse = '';
    expect(await syncBluesky(world.env)).toEqual({ ...idle, posted: 1 });
  });

  it('does not duplicate when runs overlap', async () => {
    await Promise.all([syncBluesky(world.env), syncBluesky(world.env)]);
    expect(texts()).toHaveLength(4);
  });

  it('writes nothing when it cannot see what is there', async () => {
    world.bluesky.down = true;
    await expect(syncBluesky(world.env)).rejects.toThrow('listRecords: 503');
    expect(world.bluesky.calls).toEqual([]);
  });

  it('writes nothing when the notes are not deployed', async () => {
    await syncBluesky(world.env);
    world.site.delete('/feed.json');
    await expect(syncBluesky(world.env)).rejects.toThrow('not deployed');
    expect(texts()).toHaveLength(4);
  });

  it('does not affect the Fediverse when it fails', async () => {
    await world.env.DB.prepare('INSERT INTO followers (actor, inbox, since) VALUES (?1, ?2, 0)').bind(ALICE, REMOTE_SHARED_INBOX).run();
    world.bluesky.down = true;
    world.setPosts([two, one]);
    await runSync(world.env);
    expect(world.sent.map((s) => s.body.type).sort()).toEqual(['Create', 'Create', 'Update']);
  });
});

describe('the profile', () => {
  const one = post('2026-12-02-one', '<p>Note one', { published: '2026-12-02T10:00:00+01:00' });
  const two = post('2026-12-03-two', '<p>Note two', { published: '2026-12-03T10:00:00+01:00' });
  const profile = () => world.bluesky.profile.get('self')!;
  const refTo = async (p: typeof one) => {
    const key = await recordKey(p.record);
    return { uri: `at://${DID}/app.bsky.feed.post/${key}`, cid: cidOf(world.bluesky.posts.get(key)) };
  };
  const idle = { posted: 0, replaced: 0, deleted: 0, profile: 0, kept: 0, waiting: 0 };

  it('is filled in, with the picture, the links and the pin', async () => {
    world.setPosts([two, one]);
    world.setProfile({ pinned: one.record.url });
    expect(await syncBluesky(world.env)).toEqual({ ...idle, posted: 2, profile: 1 });
    const [[key, link]] = [...world.bluesky.links];
    expect(key).toMatch(/^[2-7a-j][2-7a-z]{12}$/);
    expect(link).toMatchObject({ url: 'https://hrmnn.net/notes/', title: 'hrmnn.net/notes' });
    expect(profile()).toEqual({
      $type: 'app.bsky.actor.profile',
      displayName: 'Jan Hermann',
      description: 'Notes. Work: @hrmnn.net',
      pronouns: 'he/him',
      avatar: { $type: 'blob', ref: { $link: cidOf({ picture: 1 }) }, mimeType: 'image/png', size: 2 },
      links: [{ uri: `at://${DID}/app.bsky.actor.link/${key}`, cid: cidOf(link) }],
      pinnedPost: await refTo(one),
    });

    world.bluesky.calls = [];
    expect(await syncBluesky(world.env)).toEqual(idle);
    expect(world.bluesky.calls).toEqual([]);
  });

  it('is put back after a change in the app, except for what the site says nothing about', async () => {
    await syncBluesky(world.env);
    const before = { ...profile(), banner: { ref: { $link: 'b' } } };
    world.bluesky.profile.set('self', { ...before, description: 'Changed', pinnedPost: { uri: 'at://x', cid: 'x' } });
    world.bluesky.links.set('3zzzzzzzzzzzz', { url: 'https://example.com' });
    world.bluesky.calls = [];
    expect(await syncBluesky(world.env)).toEqual({ ...idle, profile: 1 });
    expect(world.bluesky.calls).not.toContain('com.atproto.repo.uploadBlob');
    expect(profile()).toEqual(before);
    expect(world.bluesky.links.size).toBe(1);
  });

  it('gets a new picture and new links', async () => {
    await syncBluesky(world.env);
    world.site.set('/janh/pic.png', { picture: 2 });
    world.setProfile({ links: ['https://hrmnn.net/', 'https://example.com/a'] });
    expect(await syncBluesky(world.env)).toEqual({ ...idle, profile: 1 });
    expect(profile().avatar.ref.$link).toBe(cidOf({ picture: 2 }));
    expect(profile().links).toHaveLength(2);
    expect([...world.bluesky.links.values()].map((l) => l.title)).toEqual(['hrmnn.net', 'example.com/a']);
  });

  it('pins the new version of a replaced post', async () => {
    world.setPosts([one]);
    world.setProfile({ pinned: one.record.url });
    await syncBluesky(world.env);
    const before = profile().pinnedPost;
    world.setPosts([post('2026-12-02-one', '<p>Edited', { published: '2026-12-02T10:00:00+01:00' })]);
    expect(await syncBluesky(world.env)).toEqual({ ...idle, replaced: 1, profile: 1 });
    expect(profile().pinnedPost).toEqual(await refTo(one));
    expect(profile().pinnedPost).not.toEqual(before);
  });

  it('keeps the pin while the post to pin is missing, and drops it when nothing is pinned', async () => {
    world.setPosts([one]);
    world.setProfile({ pinned: one.record.url });
    await syncBluesky(world.env);
    const before = profile().pinnedPost;
    world.setPosts([two, one]);
    world.setProfile({ pinned: two.record.url });
    world.bluesky.refuse = 'two';
    expect(await syncBluesky(world.env)).toEqual({ ...idle, waiting: 1 });
    expect(profile().pinnedPost).toEqual(before);

    world.bluesky.refuse = '';
    world.setProfile();
    await syncBluesky(world.env);
    expect(profile()).not.toHaveProperty('pinnedPost');
  });

  it('is not written with a picture that did not arrive intact', async () => {
    world.site.set('/janh/pic.png', { picture: 2 }); // not what profile.json says
    expect(await syncBluesky(world.env)).toEqual({ ...idle, waiting: 1 });
    expect(profile()).toBeUndefined();
  });

  it('is verified as Bluesky shows it', async () => {
    const verify = async () => verifyBluesky(world.env, await readSite(async (path) => world.site.get(path) ?? null));
    await syncBluesky(world.env);
    expect(await verify()).toEqual({ pending: [], stuck: [] });
    world.setProfile({ bio: 'New' });
    expect((await verify()).pending).toEqual(['the profile differs', 'Bluesky shows another bio on the profile']);
  });
});
