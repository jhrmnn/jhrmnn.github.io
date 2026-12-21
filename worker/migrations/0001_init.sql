-- ActivityPub state. Everything readable is a static file; this holds only what
-- the inbox and delivery need. Times are epoch milliseconds.

-- Who follows us, and the inbox to deliver to (their server's shared inbox when
-- it has one, so one POST reaches every follower on that server).
CREATE TABLE followers (
  actor TEXT PRIMARY KEY,
  inbox TEXT NOT NULL,
  since INTEGER NOT NULL
);

-- What has been announced, per channel ('activitypub' today; e.g. 'atproto'
-- later): one row per post record (notes/feed.json) and for the actor, with a
-- hash of the record as last announced and `ref`, the channel's own id for it
-- (the Note's id; for Bluesky it would be the post's at:// URI). Sync compares
-- the deployed records against this to decide on Create, Update or Delete; ref
-- is what a Delete names once the post's files are gone.
CREATE TABLE published (
  channel TEXT NOT NULL,
  id TEXT NOT NULL,
  ref TEXT NOT NULL,
  hash TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (channel, id)
);

-- Outgoing activities, kept while any delivery of them is pending.
CREATE TABLE activities (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- The delivery queue: one row per (activity, inbox) still to be sent. A run
-- claims due rows by pushing next_at into the future, then deletes them on
-- success or reschedules them with backoff.
CREATE TABLE deliveries (
  activity TEXT NOT NULL,
  inbox TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (activity, inbox)
);
CREATE INDEX deliveries_due ON deliveries (next_at);

-- Incoming activity ids seen recently, so redelivered activities are ignored.
CREATE TABLE seen (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
