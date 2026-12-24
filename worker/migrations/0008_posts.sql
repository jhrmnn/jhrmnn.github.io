-- One table for all posts by others that are for us (posts.ts), instead of just
-- the replies to notes. What kind of post it is follows from whom it's for, what
-- it replies to and what it quotes, like on the Fediverse itself. Which ones show
-- on the site is up to `isComment` in comments.ts.
CREATE TABLE posts (
  id TEXT PRIMARY KEY,      -- an ActivityPub id or an at:// URI
  source TEXT NOT NULL,     -- 'fediverse' or 'bluesky' (only liked replies to notes)
  author TEXT NOT NULL,     -- actor id or DID
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  url TEXT NOT NULL,        -- the original, for people
  text TEXT NOT NULL,       -- plain text, never HTML
  audience TEXT NOT NULL,   -- 'public', 'unlisted', 'followers' or 'direct'
  reply_to TEXT,            -- the post it replies to: the page if it's a note, else its id
  quote TEXT,               -- the post it quotes, likewise
  published INTEGER NOT NULL,
  inbox TEXT,               -- where to send a Like (Fediverse only)
  raw TEXT,                 -- the post as it arrived, in JSON (Fediverse only)
  like_id TEXT,             -- our like: the one we sent, or its at:// URI
  liked INTEGER NOT NULL,   -- 0 with a like_id: edited since we liked it
  archived INTEGER NOT NULL DEFAULT 0, -- off the list on /review
  changed_at INTEGER NOT NULL -- when this version arrived; the buttons on /review name it
);
CREATE INDEX posts_reply_to ON posts (reply_to, liked);
CREATE INDEX posts_author ON posts (author);

INSERT INTO posts (id, source, author, name, handle, url, text, audience, reply_to, published, inbox, like_id, liked, changed_at)
  SELECT id, source, author, name, handle, url, text, 'public', note, published, inbox, like_id, shown, changed_at FROM comments;
DROP TABLE comments;
