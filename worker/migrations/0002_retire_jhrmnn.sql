-- @jhrmnn@hrmnn.net (ap.hrmnn.net/actor) is replaced by a new account,
-- @janh@hrmnn.net (ap.hrmnn.net/janh/actor). Tell the old account's followers'
-- servers that it's gone, then forget its state: they followed the old actor,
-- not the new one, and the next sync takes the existing posts as the new
-- account's baseline, without announcing them.
DELETE FROM deliveries;
DELETE FROM activities;

INSERT INTO activities (id, body, created_at) VALUES (
  'https://ap.hrmnn.net/actor#delete',
  '{"@context":"https://www.w3.org/ns/activitystreams","id":"https://ap.hrmnn.net/actor#delete","type":"Delete","actor":"https://ap.hrmnn.net/actor","to":["https://www.w3.org/ns/activitystreams#Public"],"object":"https://ap.hrmnn.net/actor"}',
  unixepoch() * 1000
);
INSERT INTO deliveries (activity, inbox, next_at)
  SELECT 'https://ap.hrmnn.net/actor#delete', inbox, 0 FROM followers GROUP BY inbox;

DELETE FROM followers;
DELETE FROM published WHERE channel = 'activitypub';
DELETE FROM meta WHERE key = 'baseline:activitypub';
