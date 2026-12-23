// Whether the Bluesky account is like the site, on its own server and as Bluesky
// shows it. Used after a deploy, by check-bluesky.mjs.

import {
  type Site,
  comparePosts,
  compareProfile,
  hasReactions,
  readAccount,
  same,
  shownPosts,
  shownProfile,
} from './bluesky.ts';
import type { Env, Json } from './types.ts';

export interface Findings {
  pending: string[]; // the Worker's next run should fix these
  stuck: string[]; // these need a decision
}

export async function verifyBluesky(env: Pick<Env, 'BLUESKY_DID' | 'BLUESKY_PDS'>, site: Site): Promise<Findings> {
  const account = await readAccount(env);
  const { missing, changed, orphaned } = comparePosts(site.notes, account.posts);
  const { upToDate, record } = await compareProfile(site, account);
  const [shown, profile] = await Promise.all([shownPosts(account.posts.map((p) => p.uri)), shownProfile(env.BLUESKY_DID)]);

  const stuck: string[] = [];
  const pending = missing.map((note) => `not posted: ${note.url}`);
  for (const { note, old } of changed) {
    const post = shown.get(old.uri);
    if (post && hasReactions(post)) stuck.push(`differs from its note, but has reactions: ${note.url}`);
    else pending.push(`differs from its note: ${note.url}`);
  }
  for (const post of orphaned) pending.push(`posted, but not on the site: ${post.value.hrmnnNoteUrl}`);
  if (!upToDate) pending.push('the profile differs');

  for (const { uri, cid, value } of account.posts) {
    const post = shown.get(uri);
    if (!post) pending.push(`Bluesky doesn't show the post of ${value.hrmnnNoteUrl}`);
    else if (post.cid !== cid) pending.push(`Bluesky shows another version of the post of ${value.hrmnnNoteUrl}`);
  }
  const ref = ({ uri, cid }: Json) => ({ uri, cid });
  const wrong = Object.entries({
    name: (profile.displayName || undefined) === record.displayName,
    bio: (profile.description || undefined) === record.description,
    pronouns: (profile.pronouns || undefined) === record.pronouns,
    picture: Boolean(profile.avatar?.includes(record.avatar.ref.$link)),
    links: same((profile.links ?? []).map(ref), record.links),
    pin: same(profile.pinnedPost && ref(profile.pinnedPost), record.pinnedPost),
  }).flatMap(([field, ok]) => (ok ? [] : [field]));
  if (wrong.length > 0) pending.push(`Bluesky shows another ${wrong.join(', ')} on the profile`);
  return { pending, stuck };
}
