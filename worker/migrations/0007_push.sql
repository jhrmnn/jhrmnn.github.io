-- Devices that get a notification when a reply arrives (push.ts). The key that
-- signs what's sent to them is in `meta`.
CREATE TABLE subscriptions (
  endpoint TEXT PRIMARY KEY, -- where to send it: a URL at the device's push service
  p256dh TEXT NOT NULL,      -- the device's public key, to encrypt it with
  auth TEXT NOT NULL,        -- and a secret shared with it
  at INTEGER NOT NULL
);
