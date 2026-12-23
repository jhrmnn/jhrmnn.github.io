# hrmnn.net on Cloudflare, with ActivityPub

Two Cloudflare Workers, deployed from this repository:

- **`hrmnn-net`** serves the website at `hrmnn.net`. Static files only, no code
  (`wrangler.toml` at the repository root).
- **`hrmnn-net-ap`** serves `ap.hrmnn.net`, which makes the notes
  followable from Mastodon and the rest of the Fediverse as
  **`@janh@hrmnn.net`**, without a bridge (`worker/wrangler.toml`). This is the
  personal account; work is `@jhrmnn@mastodon.social`.

Pull requests get a preview of the website: a Workers Preview of `hrmnn-net`
(`wrangler preview`, the `preview` job in `.github/workflows/build.yaml`),
linked from a PR comment and deleted when the PR closes. Previews never change
production, and the ActivityPub Worker isn't previewed.

Federation has its own host so the website and the Fediverse account can move
independently. Once someone follows, the actor's address is permanent (servers
store the account under it), so it lives on a name that only has to keep
serving ActivityPub, not the website.

The account was `@jhrmnn@hrmnn.net` (actor `ap.hrmnn.net/actor`) until December
2026. Mastodon doesn't follow a username change, so `@janh` is a new account
with its own ids, and migration `0002` deletes the old one from its followers'
servers. The `jhrmnn` name is kept free for a possible self-hosted work account.
Until then, looking up the old handle finds `@janh`, since WebFinger always
answers with the one account.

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
ActivityPub id is on `ap.`, because servers only trust objects on the same
host as their actor:

| URL | What |
|---|---|
| `hrmnn.net/.well-known/webfinger` | resolves `@janh@hrmnn.net` to the actor |
| `ap.hrmnn.net/.well-known/webfinger` | the same file; Mastodon checks the actor's host too |
| `ap.hrmnn.net/janh/actor` | the actor (profile, avatar, public key) |
| `ap.hrmnn.net/janh/outbox` | every post as a `Create` |
| `ap.hrmnn.net/janh/notes/<post>` | each post as a `Note`; its `url` is the page on `hrmnn.net` |
| `ap.hrmnn.net/feed.json` | a copy of `hrmnn.net/notes/feed.json`, read by sync |

The site's files go to `_site/`, the federation host's to `_ap/`. A
`_headers` file in each sets the content types (ActivityPub's for the actor,
outbox and Notes). Each post page links its Note with
`<link rel="alternate" type="application/activity+json">`, so pasting a page
URL into Mastodon's search finds the post. Profile and post links shown on
Mastodon go to `hrmnn.net`, so `ap.` is rarely seen. A mention of the
account in someone's bio does link to `ap.hrmnn.net/`, which redirects to the
notes page. That page shows the handle and a "follow from your server" box
(`templates/blog.html.in`).

The Worker code (`worker/`) handles only what can't be static:

- **Receiving** (`POST /inbox`): verifies the HTTP signature (draft-cavage
  or RFC 9421), then handles `Follow` (store the follower, reply `Accept`),
  `Undo` of a follow, `Delete` of an account, and replies to the notes (see
  Comments below). Anything else (likes, boosts) is acknowledged and ignored.
- **Sending**: after a deploy, *sync* compares the deployed post records
  (`feed.json`) and the profile (`actor`) with what was last announced.
  It then queues a `Create` of the Note for a new post, an `Update` for an
  edited post or a changed profile, and a `Delete` for a removed post. Each goes
  once to every distinct follower inbox (a server's shared inbox covers all its
  users), signed with the actor's key. The D1 table `published` keeps, per
  channel (`activitypub`), each record's id, a hash of the version announced,
  and the Note's id. That's enough to spot a change and to name a deleted post's
  Note. No content is stored, since the deployed files hold the current version
  and git holds the old ones.
- **Mirroring to Bluesky** (`bluesky.ts`), see below.
- **Comments** (`comments.ts`, `review.ts`), see below.

What triggers sending: the `deploy` job runs in the GitHub environment
`production`, so when it succeeds GitHub sends a `deployment_status` event. The
repository webhook forwards that event to `POST /hooks/github`, which checks
GitHub's signature and runs sync right away. An hourly cron trigger retries
failed deliveries with exponential backoff (a retry that's due waits for the
next run), for up to about 2.5 days. It also re-runs sync in case a webhook got
lost, and sends what didn't fit into one run (see Limits). Sync is idempotent, so running it
again sends nothing new.

`GET /janh/followers` returns the follower count only, not the list.

State lives in D1 (`worker/migrations/`): followers, what was announced, the
delivery queue, and recently seen activity ids.

## Bluesky

The notes are mirrored to the Bluesky account `@jan.hrmnn.net`, whose server is
another Worker (`pds/`). In the same run as the Fediverse sync, after it, the
Worker lists the account's posts and evens out the difference:

- A note without a post is posted, dated like the note on the website. Up to 300
  characters it's posted in full. A longer one becomes an excerpt, cut
  after a whole sentence if possible, with a card linking to the page. A short
  note with links or images gets the card too, since the post is plain text.
- A post whose note was removed is deleted.
- Posts written in the app are left alone. The mirrored ones are recognised by an
  extra field in the post, `hrmnnNoteUrl`.

Nothing else is stored, so a run fills in whatever is missing, and a failed one is
made up for by the next (hourly, or after a deploy).

Editing a note doesn't change its post. To carry an edit over, delete the post on
Bluesky: the next run posts the note again as it is now, with the same date but
without the likes and replies. This also means that a note can't be kept off
Bluesky by deleting its post.

To turn it on, create an app password in the Bluesky app (Settings → Privacy and
security → App passwords), signed in as `@jan.hrmnn.net`. Add it in the
Cloudflare dashboard to `hrmnn-net-ap` as the secret `BLUESKY_APP_PASSWORD`. The
next run then posts all notes. Revoking the app password turns it off.

## Comments

People comment on a note by replying to it on Bluesky or from their own
Fediverse server; each note's page links to both. Approved replies are shown on
the page as plain text, with a link to the original.

- **Collecting**: Fediverse replies arrive in the inbox. Bluesky's public API is
  asked once an hour, at half past. Only public replies directly to a note count,
  not replies to replies, and nothing is passed on between the networks. Replies
  without text are ignored, and so are Bluesky accounts that ask not to be shown
  to people who aren't signed in.
- **Approving**: at <https://ap.hrmnn.net/review>, behind a Cloudflare Access
  sign-in. The page links a private RSS feed of what's waiting.
- **Changes**: an edited comment has to be approved again, and one deleted at
  the source is deleted here too. A rejected one stays rejected.
- **Showing**: a script on the note's page fetches
  `ap.hrmnn.net/janh/comments/<note>`, so an approval shows within a minute or
  so, without a build.

To turn it on, add the sign-in. Until then the review page is closed, and
comments wait.

1. Cloudflare dashboard → Zero Trust → Access controls → Applications → create a
   *self-hosted* application with the public hostname `ap.hrmnn.net` and the
   path `review`. **Don't leave the path empty**: Access would then block the
   whole host, and with it federation.
2. Give it a policy that allows only your email address.
3. Add two secrets to `hrmnn-net-ap`: `ACCESS_AUD`, the application's *Application
   Audience (AUD) Tag* (under its additional settings), and `ACCESS_TEAM_DOMAIN`,
   the Zero Trust team's `<team>.cloudflareaccess.com`.
4. Open <https://ap.hrmnn.net/review>, sign in, and subscribe to the feed linked
   at the bottom. Its address is derived from `GITHUB_WEBHOOK_SECRET`, so
   changing that secret changes the address.

The Worker checks the sign-in itself, so a mistake in the Access setup leaves the
page closed, not open.

## Setup (one-time, in this order)

### 1. Move the hrmnn.net DNS zone to Cloudflare

The Workers serve `hrmnn.net` itself and `ap.hrmnn.net`, which requires the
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
- **Everything else Fastmail set up**: the `mta-sts` `A` records, the
  `_mta-sts` and `_smtp._tls` `CNAME`s (encrypted mail delivery and its
  reports), and the wildcard `*.hrmnn.net` `A` and `MX`. Cloudflare's import
  can miss some of these, so compare with Fastmail's zone export.
- **Other subdomains**, e.g. a `CNAME` to `jhrmnn.github.io` for another
  GitHub Pages site.
- **Proxy status**: everything *DNS only*. The import may turn the cloud on for
  `A`, `AAAA` and `CNAME` records; for the DKIM `CNAME`s that breaks mail
  signing. Keep the GitHub Pages `A`/`AAAA` records for `hrmnn.net` and the
  `www` `CNAME` as they are (DNS only), so the site keeps working until the
  cutover in step 5.
- If DNSSEC is on at the registrar, turn it off before switching nameservers
  and enable Cloudflare's afterwards.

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

The repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are
used by the deploy and the PR previews. The token needs:

- *Account → Workers Scripts: Edit*
- *Account → D1: Edit*
- *Zone (hrmnn.net) → Workers Routes: Edit*
- *Account → Workers R2 Storage: Edit*, only for the Bluesky account's server
  (`pds/README.md`)

The "Edit Cloudflare Workers" template plus D1 covers the rest.

### 5. Merge, then set the Worker's secrets

Merging deploys both Workers. The site Worker's deploy fails while the GitHub
Pages `A`/`AAAA` records for `hrmnn.net` still exist, since a custom domain
needs the name to itself: delete them, then re-run the failed `deploy` job. The
site is unreachable for the minute in between.

Then, in the dashboard under Workers & Pages → `hrmnn-net-ap` → Settings →
Variables and Secrets, add two secrets:

- `AP_PRIVATE_KEY`: the contents of `ap_private.pem`. Base64 of the file also
  works, if pasting multiple lines is awkward.
- `GITHUB_WEBHOOK_SECRET`: a random string, e.g. from `openssl rand -hex 32`.

### 6. GitHub webhook

Repository Settings → Webhooks → Add webhook:

- Payload URL: `https://ap.hrmnn.net/hooks/github`
- Content type: `application/json`
- Secret: the same `GITHUB_WEBHOOK_SECRET`
- Events: *Let me select individual events* → **Deployment statuses** only

GitHub sends a `ping` right away, which should show a green tick.

### 7. Turn off GitHub Pages

Repository Settings → Pages → disable. Nothing deploys there anymore. If
another repository serves a subdomain from GitHub Pages, check it still works.

### 8. Redirect www to hrmnn.net

The Workers answer only for `hrmnn.net` and `ap.hrmnn.net`; `www` is a
Cloudflare redirect rule:

1. DNS: set the `www` `CNAME` (to `hrmnn.net`) to *Proxied*. Redirect rules
   only apply to traffic through Cloudflare.
2. Rules → Templates → *Redirect from WWW to root*. That creates a redirect rule
   for hostname `www.hrmnn.net` to
   `concat("https://hrmnn.net", http.request.uri.path)`, status 301, keeping
   the query string.

## Checking it

```sh
curl -s 'https://hrmnn.net/.well-known/webfinger?resource=acct:janh@hrmnn.net'
curl -s 'https://ap.hrmnn.net/.well-known/webfinger?resource=acct:janh@hrmnn.net'
curl -si https://ap.hrmnn.net/janh/actor | head -5   # content-type: application/activity+json
curl -s https://ap.hrmnn.net/janh/followers          # {"totalItems":0,...}
curl -s https://ap.hrmnn.net/janh/comments/2026-09-10-agent-virus  # {"comments":[]}
curl -si https://ap.hrmnn.net/review | head -1       # 302 to the sign-in (403 before it's set up)
curl -sI https://www.hrmnn.net/notes/ | grep -i location  # https://hrmnn.net/notes/
```

Then search for `@janh@hrmnn.net` on a Mastodon account and follow. The
follow should be accepted within seconds, and the count at `/janh/followers`
should go up. The next post you push shows up in that account's home timeline
once the deploy finishes.

The first sync (the first webhook, or the cron) only records the posts that
already exist. Turning federation on doesn't re-post the archive.

Logs: dashboard → `hrmnn-net-ap` → Observability, or `npx wrangler tail -c worker/wrangler.toml`.

## Local development

```sh
npm ci
npm run typecheck && npm test           # tests run inside workerd, with a local D1
make                                    # renders _site/ and _ap/
npx wrangler d1 migrations apply hrmnn-net-activitypub --local -c worker/wrangler.toml
printf 'AP_PRIVATE_KEY="%s"\nGITHUB_WEBHOOK_SECRET="dev"\n' "$(base64 -w0 ap_private.pem)" > worker/.dev.vars
npm run dev                             # ap.hrmnn.net locally
npx wrangler dev                        # the static site
```

## Limits and non-goals

- Likes and boosts aren't stored or shown on the site.
- `@janh` can't reply on the Fediverse: answer from another account, or on
  Bluesky.
- A note's page links its Bluesky post by a key derived from the note's date
  (`recordKey`), so changing the date of a published note breaks that link and
  the collecting of its Bluesky comments.
- Outgoing requests are signed with draft-cavage only, which every server
  accepts. Incoming requests can use either format.
- One run sends at most 40 deliveries, under Workers Free's 50 outbound requests
  per invocation. The rest go on the next run (cron). Set `DELIVERY_BATCH` as a
  Worker variable on a paid plan to raise it.
- A change to how post content renders (Markdown handling) changes every
  record, so each post then goes out once as an `Update`. A change that only
  affects the Note's shape (`activitypub.py`) isn't announced; servers see it
  when they next fetch the Note.
