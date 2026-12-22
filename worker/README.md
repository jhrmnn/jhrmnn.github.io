# hrmnn.net on Cloudflare, with ActivityPub

Two Cloudflare Workers, deployed from this repository:

- **`hrmnn-net`** serves the website at `hrmnn.net`. Static files only, no code
  (`wrangler.toml` at the repository root).
- **`hrmnn-net-social`** serves `social.hrmnn.net`, which makes the notes
  followable from Mastodon and the rest of the Fediverse as
  **`@hrmnn.net@hrmnn.net`**, without a bridge (`worker/wrangler.toml`).

Federation has its own host so the website and the Fediverse account can move
independently. Once someone follows, the actor's address is permanent (servers
store the account under it), so it lives on a name that only has to keep
serving ActivityPub, not the website.

## How it works

Each post is first turned into a protocol-neutral record (`posts.py`): a
[JSON Feed 1.1](https://www.jsonfeed.org/version/1.1/) item with the title,
HTML and plain-text content, dates, and the URL of its ActivityPub form. It's
written to `/notes/<post>/post.json`, and all of them together make
`/notes/feed.json`, which is also an ordinary feed for feed readers. The page
and every published form are rendered from that record alone. The publication
date is the filename's day, with the time of the first commit when that commit
was on the same day, and otherwise midnight (e.g. for backfilled posts).

Everything a Fediverse server *reads* is a static file, written by `make`
(`activitypub.py`). The website gets only WebFinger; everything with an
ActivityPub id is on `social.`, because servers only trust objects on the same
host as their actor:

| URL | What |
|---|---|
| `hrmnn.net/.well-known/webfinger` | resolves `@hrmnn.net@hrmnn.net` to the actor |
| `social.hrmnn.net/.well-known/webfinger` | the same file; Mastodon checks the actor's host too |
| `social.hrmnn.net/actor` | the actor (profile, avatar, public key) |
| `social.hrmnn.net/outbox` | every post as a `Create` |
| `social.hrmnn.net/notes/<post>` | each post as a `Note`; its `url` is the page on `hrmnn.net` |
| `social.hrmnn.net/feed.json` | a copy of `hrmnn.net/notes/feed.json`, read by sync |

The site's files go to `_site/`, the federation host's to `_social/`. A
`_headers` file in each sets the content types (ActivityPub's for the actor,
outbox and Notes). Each post page links its Note with
`<link rel="alternate" type="application/activity+json">`, so pasting a page
URL into Mastodon's search finds the post. Profile and post links shown on
Mastodon go to `hrmnn.net`, so `social.` is rarely seen; opening it in a
browser redirects to the website.

The Worker code (`worker/`) handles only what can't be static, both of them
messages:

- **Receiving** (`POST /inbox`): verifies the HTTP signature (draft-cavage
  or RFC 9421), then handles `Follow` (store the follower, reply `Accept`),
  `Undo` of a follow, and `Delete` of an account. Anything else (likes, boosts,
  replies) is acknowledged and ignored.
- **Sending**: after a deploy, *sync* compares the deployed post records
  (`feed.json`) and the profile (`actor`) with what was last announced.
  It then queues a `Create` of the Note for a new post, an `Update` for an
  edited post or a changed profile, and a `Delete` for a removed post. Each goes
  once to every distinct follower inbox (a server's shared inbox covers all its
  users), signed with the actor's key. The D1 table `published` keeps, per
  channel (`activitypub`), each record's id, a hash of the version announced,
  and the Note's id. That's enough to spot a change and to name a deleted post's
  Note. No content is stored, since the deployed files hold the current version
  and git holds the old ones. Another channel, e.g. Bluesky, would track the
  same records under its own name.

What triggers sending: the `deploy` job runs in the GitHub environment
`production`, so when it succeeds GitHub sends a `deployment_status` event. The
repository webhook forwards that event to `POST /hooks/github`, which checks
GitHub's signature and runs sync right away. A cron trigger every 10 minutes
retries failed deliveries with exponential backoff, for up to about 2.5 days. It
also re-runs sync in case a webhook got lost. Sync is idempotent, so running it
again sends nothing new.

`GET /followers` returns the follower count only, not the list.

State lives in D1 (`worker/migrations/`): followers, what was announced, the
delivery queue, and recently seen activity ids.

## Setup (one-time, in this order)

### 1. Move the hrmnn.net DNS zone to Cloudflare

The Workers serve `hrmnn.net` itself and `social.hrmnn.net`, which requires the
zone on Cloudflare. In the dashboard, add the site `hrmnn.net` (Free plan), let
it import the existing records, then switch the nameservers at the registrar
from Fastmail's to the two Cloudflare gives you.

Before switching, check that the imported records include:

- **Fastmail mail**: the `MX` records, the SPF `TXT`, the DKIM `CNAME`s
  (`fm1`, `fm2`, `fm3._domainkey`) and any `SRV` records, exactly as
  Fastmail's domain settings list them. Set them to *DNS only* (grey cloud,
  not proxied). Most of them point at names Fastmail controls, so Fastmail can
  change servers and rotate DKIM keys without you editing anything. Without
  them, mail to @hrmnn.net stops.
- **Bluesky**: the `TXT` record `_atproto.hrmnn.net` (`did=did:plc:…`). This is
  what verifies the Bluesky handle `hrmnn.net`. If it's missing, the handle
  shows as invalid. Copy it from Fastmail's DNS settings, or look it up with
  `dig TXT _atproto.hrmnn.net` before switching.
- Drop the old GitHub Pages `A`/`CNAME` records for `hrmnn.net`. Each Worker
  deploy creates its own record for its custom domain.

### 2. Signing key

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out ap_private.pem
openssl pkey -in ap_private.pem -pubout -out ap_public.pem
```

Commit **`ap_public.pem`** at the repository root. It goes into the actor
document. Keep **`ap_private.pem`** off the repository (it's gitignored). It
becomes a Cloudflare secret in step 5.

### 3. D1 database

Dashboard → Storage & Databases → D1 → Create → name it
`hrmnn-net-activitypub`. Put its id into `worker/wrangler.toml`
(`database_id`). The
deploy job applies the migrations.

### 4. Cloudflare API token

The repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
already exist for the PR previews. The token additionally needs:

- *Account → Workers Scripts: Edit*
- *Account → D1: Edit*
- *Zone (hrmnn.net) → Workers Routes: Edit*

The "Edit Cloudflare Workers" template plus D1 covers these.

### 5. Merge, then set the Worker's secrets

Merging deploys both Workers. Then, in the dashboard under Workers & Pages →
`hrmnn-net-social` → Settings → Variables and Secrets, add two secrets:

- `AP_PRIVATE_KEY`: the contents of `ap_private.pem`. Base64 of the file also
  works, if pasting multiple lines is awkward.
- `GITHUB_WEBHOOK_SECRET`: a random string, e.g. from `openssl rand -hex 32`.

### 6. GitHub webhook

Repository Settings → Webhooks → Add webhook:

- Payload URL: `https://social.hrmnn.net/hooks/github`
- Content type: `application/json`
- Secret: the same `GITHUB_WEBHOOK_SECRET`
- Events: *Let me select individual events* → **Deployment statuses** only

GitHub sends a `ping` right away, which should show a green tick.

### 7. Turn off GitHub Pages

Repository Settings → Pages → disable. Nothing deploys there anymore.

## Checking it

```sh
curl -s 'https://hrmnn.net/.well-known/webfinger?resource=acct:hrmnn.net@hrmnn.net'
curl -s 'https://social.hrmnn.net/.well-known/webfinger?resource=acct:hrmnn.net@hrmnn.net'
curl -si https://social.hrmnn.net/actor | head -5   # content-type: application/activity+json
curl -s https://social.hrmnn.net/followers          # {"totalItems":0,...}
```

Then search for `@hrmnn.net@hrmnn.net` on a Mastodon account and follow. The
follow should be accepted within seconds, and the count at `/followers`
should go up. The next post you push shows up in that account's home timeline
once the deploy finishes.

The first sync (the first webhook, or the cron) only records the posts that
already exist. Turning federation on doesn't re-post the archive.

Logs: dashboard → `hrmnn-net-social` → Observability, or `npx wrangler tail -c worker/wrangler.toml`.

## Local development

```sh
npm ci
npm run typecheck && npm test           # tests run inside workerd, with a local D1
make                                    # renders _site/ and _social/
npx wrangler d1 migrations apply hrmnn-net-activitypub --local -c worker/wrangler.toml
printf 'AP_PRIVATE_KEY="%s"\nGITHUB_WEBHOOK_SECRET="dev"\n' "$(base64 -w0 ap_private.pem)" > worker/.dev.vars
npm run dev                             # social.hrmnn.net locally
npx wrangler dev                        # the static site
```

## Limits and non-goals

- Replies, likes and boosts aren't stored or shown on the site.
- Outgoing requests are signed with draft-cavage only, which every server
  accepts. Incoming requests can use either format.
- One run sends at most 40 deliveries, under Workers Free's 50 outbound requests
  per invocation. The rest go on the next run (cron). Set `DELIVERY_BATCH` as a
  Worker variable on a paid plan to raise it.
- A change to how post content renders (Markdown handling) changes every
  record, so each post then goes out once as an `Update`. A change that only
  affects the Note's shape (`activitypub.py`) isn't announced; servers see it
  when they next fetch the Note.
