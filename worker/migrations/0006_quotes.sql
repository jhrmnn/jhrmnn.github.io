-- Fediverse posts that quote a note, each with our approval (quotes.ts).
CREATE TABLE quotes (
  id TEXT PRIMARY KEY,     -- of the approval: /janh/quotes/<id>
  quote TEXT NOT NULL,     -- the quoting post's ActivityPub id
  note TEXT NOT NULL,      -- the quoted Note's
  author TEXT NOT NULL,    -- the quoting post's author
  at INTEGER NOT NULL
);
CREATE INDEX quotes_quote ON quotes (quote);
CREATE INDEX quotes_author ON quotes (author);
