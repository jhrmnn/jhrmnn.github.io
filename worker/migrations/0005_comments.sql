-- Replies to the notes, and which are shown on the site: the ones we like
-- (comments.ts). From the Fediverse, all are kept, to be liked on /review
-- (review.ts); from Bluesky, only those liked there.
CREATE TABLE comments (
  id TEXT PRIMARY KEY,      -- the reply's id: an ActivityPub id or an at:// URI
  source TEXT NOT NULL,     -- 'fediverse' or 'bluesky'
  note TEXT NOT NULL,       -- the URL of the note's page
  author TEXT NOT NULL,     -- actor id or DID
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  url TEXT NOT NULL,        -- the original, for people
  text TEXT NOT NULL,       -- plain text, never HTML
  published INTEGER NOT NULL,
  inbox TEXT,               -- where to send a Like (Fediverse only)
  like_id TEXT,             -- our like: the one we sent, or its at:// URI
  shown INTEGER NOT NULL,   -- 0 with a like_id: edited since we liked it
  changed_at INTEGER NOT NULL -- when this version arrived; a like names it
);
CREATE INDEX comments_note ON comments (note, shown);
CREATE INDEX comments_author ON comments (author);
