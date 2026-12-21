-- ActivityPub state. Everything readable is a static file; this holds only what
-- the inbox and delivery need. Times are epoch milliseconds.

-- Who follows us, and the inbox to deliver to (their server's shared inbox when
-- it has one, so one POST reaches every follower on that server).
CREATE TABLE followers (
  actor TEXT PRIMARY KEY,
  inbox TEXT NOT NULL,
  since INTEGER NOT NULL
);

-- What has been announced to followers: one row per object (each post's Note,
-- and the actor itself) with a hash of the version last sent. Sync compares the
-- deployed static files against this to decide on Create, Update or Delete.
CREATE TABLE published (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  changed_at INTEGER NOT NULL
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
