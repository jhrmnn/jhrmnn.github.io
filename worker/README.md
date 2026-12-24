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
| `ap.hrmnn.net/janh/featured` | the pinned posts (`pinned: true` in a post's front matter) |
| `ap.hrmnn.net/janh/notes/<post>` | each post as a `Note`; its `url` is the page on `hrmnn.net` |
| `ap.hrmnn.net/janh/profile-pic-web.png` | the picture |
| `ap.hrmnn.net/feed.json` | a copy of `hrmnn.net/notes/feed.json`, read by sync |
| `ap.hrmnn.net/profile.json` | the profile for Bluesky, read by sync |

The site's files go to `_site/`, the federation host's to `_ap/`. A
`_headers` file in each sets the content types (ActivityPub's for the actor,
outbox, pinned posts and Notes). Each post page links its Note with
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
  Comments below). It also approves quotes (`quotes.ts`): Mastodon only shows a
  quote if the quoted author's server agreed, so the Notes say anyone may quote
  them, and every `QuoteRequest` gets an `Accept` naming an approval, which other
  servers check at `/janh/quotes/<id>`. Anything else is acknowledged and ignored:
  likes, boosts, and messages.
- **Sending**: after a deploy, *sync* compares the deployed post records
  (`feed.json`) and the profile (`actor`) with what each follower's server was
  sent, and queues what's missing there: a `Create` of the Note for a post it
  doesn't have, an `Update` for an edited post or a changed profile, and a
  `Delete` for a removed post. Each goes once to a server's shared inbox, which
  covers all its users, signed with the actor's key. Servers can't be asked what
  they have, so D1 keeps it: `published` has a row for every post there has ever
  been, with a hash of its current version and the Note's id, and `sent` has the
  version each inbox was sent. No content is stored, since the deployed files hold
  the current version and git holds the old ones.
- **A new follower's server** was sent nothing, so a minute after the follow, sync sends it all
  posts, with their original dates (Mastodon keeps old ones out of home
  timelines). It ignores those it already has, so it also gets an `Update` of
  every edited post and a `Delete` of every removed one, in case it has outdated
  copies. Mastodon sorts a profile by when posts arrived, so they go out one at a
  time, oldest first. This waits until the server has our `Accept`, since Mastodon drops posts
  from accounts nobody there follows.
- **Mirroring to Bluesky** (`bluesky.ts`), see below.
- **Comments and other posts** (`comments.ts`, `posts.ts`, `review.ts`, `push.ts`), see below.

What triggers sending: after a deploy, the CI job `announce` calls
`POST /hooks/deployed` (`github.ts`). It proves who it is with a token that GitHub signs
for each run, so there's no secret to set up. The Worker answers 503 until the
version that this run deployed is live, and the job asks again. If the call never
gets through, the job fails; it can be re-run on its own.

All sending is done by one Durable Object (`sender.ts`), which is **idle when there's
nothing to send**. It runs after a deploy and whenever a request queues something
(e.g. the `Accept` of a follow). Each run does everything there is to do: sync, the queue, and
Bluesky. At its end it sets an alarm only if something is left: a failed
delivery (retried with exponential backoff, for up to about 2.5 days), what didn't
fit into one run (see Limits), a new follower's server that has yet to process our
`Accept`, or a run that failed (tried again after a minute, then later and later, up to
every 12 hours). Sync is idempotent, so running it again sends nothing new.

Nothing runs on a schedule.

`GET /janh/followers` returns the follower count only, not the list.

State lives in D1 (`worker/migrations/`): followers, what each was sent, the
delivery queue, and recently seen activity ids.

## Profile

The name, bio, pronouns, picture and links of both accounts come from `personal`
in `data/cv.yaml` (see `personal.py`), and the pins from `pinned: true` in a post's
front matter, which also puts the post at the top of the notes page. Bluesky has room for one pin, so it gets the newest. Edit them there,
not in the Bluesky app: the next run overwrites what was changed in the app.

The picture's URL on the Fediverse ends in a hash of its contents, since servers
keep their copy until the URL changes.

## Bluesky

The notes and the profile are mirrored to the Bluesky account `@jan.hrmnn.net`,
whose server is another Worker (`pds/`). In the same run as the Fediverse sync, the
Worker compares the account with the site and evens out the difference:

- A note without a post is posted, dated like the note on the website. Up to 300
  characters it's posted in full. A longer one becomes an excerpt, cut
  after a whole sentence if possible, with a card linking to the page. A short
  note with links or images gets the card too, since the post is plain text.
- A post that no longer matches its note is deleted and posted again, because Bluesky
  ignores edits later than five minutes after posting. That would cost its likes,
  replies, reposts and quotes, so a post that has any is **left as it is**. To
  replace it anyway, delete it on Bluesky, and the next run posts the note again.
  Only what the post shows counts: an edit further down a long note, or another
  date, changes nothing.
- A post whose note was removed is deleted.
- Whatever differs on the profile is corrected. Fields the site says nothing about
  (e.g. a banner) are left alone.
- Posts written in the app are left alone. The mirrored ones are recognised by an
  extra field in the post, `hrmnnNoteUrl`.

Nothing else is stored, so a run fills in whatever is missing, and a failed one is
tried again later. What's changed or deleted in the app is put back by the next run, at the
latest after the daily build. This also means that a note
can't be kept off Bluesky by deleting its post. A change to how excerpts are made
(`bluesky.ts`) replaces every post it affects.

After each deploy, the CI job `announce` then waits (`check-bluesky.mjs`) up to 10 minutes
for the account to match, both on its own server and as Bluesky shows it. It fails if
it doesn't, or if a post was left as it is. The site is live by then either way. To
check at any time: `make notes && node worker/check-bluesky.mjs` (needs the full git
history).

To turn it on, create an app password in the Bluesky app (Settings → Privacy and
security → App passwords), signed in as `@jan.hrmnn.net`. Add it in the
Cloudflare dashboard to `hrmnn-net-ap` as the secret `BLUESKY_APP_PASSWORD`. The
next run, e.g. after a deploy, then posts all notes. Revoking the app password turns it off; the CI job
then fails as soon as something changes.

## Comments

People comment on a note by replying to it on Bluesky or from their own
Fediverse server; each note's page links to both. **Liking a reply there shows it
on the page**, as plain text with a link to the original. Unliking it takes it
down.

- **Bluesky**: like the reply in the app, as `@jan.hrmnn.net`. The like is stored
  on the account's own server (`pds/`), which sends its latest likes here
  right away. If that fails, the next like or unlike makes up for it.
- **Fediverse**: `@janh` has no app, so there's a page to like posts with, see
  below. A like from another account, e.g. the work one, doesn't count: servers
  tell only the author about it.
- **What counts**: only public replies directly to a note, not replies to
  replies, and nothing is passed on between the networks. Replies without text
  don't show, nor do those by Bluesky accounts that ask not to be shown to people
  who aren't signed in.
- **Changes**: a reply deleted at the source goes from the page too. Fediverse
  servers tell us; Bluesky doesn't, so it's asked whenever somebody opens a note
  that has comments from there (at most once a minute). One edited
  on the Fediverse is hidden until liked again.
- **Showing**: a script on the note's page fetches
  `ap.hrmnn.net/janh/comments/<note>`, so there's no build involved.

For Bluesky, run the **Deploy PDS** workflow once (`pds/README.md`), after this Worker
is deployed. Until then, likes there don't show.

### Posts from the Fediverse

<https://ap.hrmnn.net/review>, behind a Cloudflare Access sign-in, lists the posts
by others that are for `@janh`. The Fediverse has only one kind of post; what makes
it a private message, a reply or a quote are its fields, and the page shows those:

- **Who may see it** (`to`, `cc`): public, quiet public, followers only, or only the
  people named, which is what Mastodon calls a private mention. None of it is
  encrypted.
- **What it's about** (`inReplyTo`, `quote`): the post it replies to or quotes.
- **Whom it mentions** (`tag`).

A post is for `@janh` if it's addressed to or mentions the account, or replies to
or quotes a note. Replies to replies usually mention everyone in the thread. Any
post can be liked, which sends its author a real Like, but only what counts as a
comment then shows on the site (`isComment` in `comments.ts`).

**Archive** only takes a post off the list; an edit by its author brings it back.
Posts are kept in full, as they arrived, since servers send them only once. If their
author deletes them, they're deleted here too. Posts can't be answered from the page.

To set up the sign-in (until then the page is closed, and posts wait):

1. Cloudflare dashboard → Zero Trust → Access controls → Applications → create a
   *self-hosted* application with the public hostname `ap.hrmnn.net` and the
   path `review`. **Don't leave the path empty**: Access would then block the
   whole host, and with it federation.
2. Give it a policy that allows only your email address.
3. Add the secret `ACCESS_AUD` to `hrmnn-net-ap`: the application's *Application
   Audience (AUD) Tag* (under its additional settings). The team's domain is
   `ACCESS_TEAM_DOMAIN` in `worker/wrangler.toml`; keep it in step if you rename
   the team.
4. Open <https://ap.hrmnn.net/review> and sign in.

For notifications on an iPhone, open the page in Safari, choose Share → *Add to
Home Screen*, open it from there, sign in, and tap *Turn on notifications*. The
first one arrives right away. The app has its own sign-in, separate from
Safari's; how long it lasts is the Access application's *session duration*.
Notifications come even when it has expired. The Worker sends them itself (`push.ts`),
encrypted, through the phone maker's push service, with a key it makes on first
use and keeps in the database. Bluesky's app has its own.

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
Variables and Secrets, add a secret:

- `AP_PRIVATE_KEY`: the contents of `ap_private.pem`. Base64 of the file also
  works, if pasting multiple lines is awkward.

### 6. Turn off GitHub Pages

Repository Settings → Pages → disable. Nothing deploys there anymore. If
another repository serves a subdomain from GitHub Pages, check it still works.

### 7. Redirect www to hrmnn.net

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
should go up. The existing posts appear on the profile a minute or two later,
and the next post you push shows up in that account's home timeline once the
deploy finishes.

Logs: dashboard → `hrmnn-net-ap` → Observability, or `npx wrangler tail -c worker/wrangler.toml`.

## Local development

```sh
npm ci
npm run typecheck && npm test           # tests run inside workerd, with a local D1
make                                    # renders _site/ and _ap/
npx wrangler d1 migrations apply hrmnn-net-activitypub --local -c worker/wrangler.toml
printf 'AP_PRIVATE_KEY="%s"\n' "$(base64 -w0 ap_private.pem)" > worker/.dev.vars
npm run dev                             # ap.hrmnn.net locally
npx wrangler dev                        # the static site
```

## Limits and non-goals

- On a server where nobody follows the account, only the pinned posts show up.
  Mastodon doesn't read the outbox.
- A deleted Note can't come back: Mastodon remembers its id and refuses it. To
  delete a post there and send it afresh, set `fediverse_version: 2` (then 3, ...)
  in its front matter. That gives its Note a new id, ending in `-v2`; the page's URL stays.
  Likes and replies are lost. Edits don't need this, they're sent as an `Update`.
- A pinned post can be out of order on a server that looked up the profile before
  anyone there followed, since it already has that one.
- A delivery that fails for 2.5 days is given up, and that server isn't sent it
  again.
- Other people's likes and boosts aren't stored or shown on the site.
- `@janh` can like replies to the notes, but not answer them or like anything
  else: do that from another account.
- A note's page links its Bluesky post by a key derived from the note's date
  (`recordKey`), so changing the date of a published note breaks that link and
  the collecting of its Bluesky comments.
- Outgoing requests are signed with draft-cavage only, which every server
  accepts. Incoming requests can use either format.
- One run sends at most 40 deliveries, under Workers Free's 50 outbound requests
  per invocation. The rest go on the next run, seconds later. Set `DELIVERY_BATCH` as a
  Worker variable on a paid plan to raise it.
- A change to how post content renders (Markdown handling) changes every
  record, so each post then goes out once as an `Update`. A change that only
  affects the Note's shape (`activitypub.py`) isn't announced; servers see it
  when they next fetch the Note.
