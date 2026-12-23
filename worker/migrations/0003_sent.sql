-- What each follower inbox has been sent (or is queued to get): the version of
-- each `published` row, i.e. its hash, or 'deleted'. Sync sends whatever
-- differs, so an inbox without rows here, a new server's, gets everything.
--
-- `published` now says what's on the site: a row for every post there has ever
-- been, and for the actor. There's no baseline anymore.
CREATE TABLE sent (
  inbox TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  PRIMARY KEY (inbox, id)
);
DELETE FROM meta WHERE key = 'baseline:activitypub';
