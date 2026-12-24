-- Private messages and mentions on the Fediverse (messages.ts), to be read on
-- /review (review.ts). Apart from `comments`, so that they can't end up on the site.
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,     -- actor id
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  url TEXT NOT NULL,        -- the original, for people; often they can't open a private one
  text TEXT NOT NULL,       -- plain text, never HTML
  private INTEGER NOT NULL, -- 0 for a public post that mentions us
  note TEXT,                -- the URL of the note's page, if it's a reply to one
  published INTEGER NOT NULL,
  changed_at INTEGER NOT NULL -- when this version arrived; removing it names it
);
CREATE INDEX messages_author ON messages (author);
