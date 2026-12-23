-- Comments on the notes: public direct replies from the Fediverse and Bluesky
-- (comments.ts). Each waits as 'pending' until reviewed (review.ts), and only
-- 'approved' ones are shown. Rejected ones are kept, so they don't come back.
CREATE TABLE comments (
  id TEXT PRIMARY KEY,      -- the reply's id: an ActivityPub id or an at:// URI
  source TEXT NOT NULL,     -- 'fediverse' or 'bluesky'
  note TEXT NOT NULL,       -- id of the Note replied to, also for Bluesky
  author TEXT NOT NULL,     -- actor id or DID
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  url TEXT NOT NULL,        -- the original, for people
  text TEXT NOT NULL,       -- plain text, never HTML
  published INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  changed_at INTEGER NOT NULL -- when this version arrived; a review names it
);
CREATE INDEX comments_note ON comments (note, status);
CREATE INDEX comments_author ON comments (author);
