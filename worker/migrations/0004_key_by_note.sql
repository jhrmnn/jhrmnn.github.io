-- Posts are now known by their Note's id (`ref`), not the page's URL. So a new
-- `fediverse_version` of a post, which has a new Note id, is a new row, and the old one
-- counts as removed: servers get a Delete of the old Note and a Create of the
-- new one.
UPDATE sent SET id = coalesce(
  (SELECT ref FROM published p WHERE p.channel = 'activitypub' AND p.id = sent.id), id);
UPDATE published SET id = ref;
ALTER TABLE published DROP COLUMN ref;
