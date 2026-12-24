# jan.hrmnn.net: the Bluesky account's own server

The personal Bluesky account **`@jan.hrmnn.net`** lives on its own server (a
*PDS*), a Cloudflare Worker running [Cirrus](https://github.com/ascorbic/cirrus).
It's the counterpart of `@janh@hrmnn.net` on the Fediverse (`worker/`). The work
account `@hrmnn.net` isn't affected; it stays on Bluesky's servers.

- `index.ts` is Cirrus as is, except that `jan.hrmnn.net/` redirects to the
  notes, and that when a like is added or removed, it sends the latest ones to the
  other Worker, `hrmnn-net-ap` (`worker/README.md`, "Comments"). That Worker has
  to be deployed first.
- Posts live in the Worker's Durable Object, images in the R2 bucket
  `hrmnn-net-pds-blobs`.
- The account's identity is `did:web:jan.hrmnn.net`. It doesn't depend on
  Bluesky's directory, but it's **permanent**: another hostname means a new
  account.

It's deployed by the **Deploy PDS** workflow (`.github/workflows/pds.yaml`), which
only runs when started by hand. The server rarely changes, and an unrelated push
to the site shouldn't restart it. Ordinary CI only checks that it builds.

## Setup (one-time)

Needs a browser, and a terminal for one command.

1. In the Cloudflare dashboard, enable **R2** (free tier, but it asks for a
   payment method).
2. Still there, edit the API token that GitHub uses (My Profile → API Tokens, or
   Manage Account → Account API Tokens) and add *Account → Workers R2 Storage:
   Edit*.
3. Generate the account's signing key:

   ```sh
   openssl rand -hex 32
   ```

   **Save it in a password manager.** It's the account's identity, and neither
   GitHub nor Cloudflare ever shows it again.
4. On GitHub, under Settings → Secrets and variables → Actions, add two
   repository secrets:
   - `PDS_SIGNING_KEY`: the key from step 3
   - `PDS_PASSWORD`: a new password for the account, saved as well
5. Actions → **Deploy PDS** → Run workflow. It creates the image bucket and the
   remaining secrets, deploys, waits until the server responds, and announces it
   to Bluesky.
6. On [bsky.app](https://bsky.app), sign in with the hosting provider set to
   *Custom*, `https://jan.hrmnn.net`. The profile and the notes are filled in by the
   other Worker (`worker/README.md`, "Bluesky").
7. Delete both `PDS_` secrets from GitHub. Cloudflare has the key and a hash of
   the password, and later runs don't need them.

`jan.hrmnn.net` gets a DNS record of its own, so Fastmail's wildcard no longer
covers it: mail to `<anything>@jan.hrmnn.net` stops arriving.

## Changing the password

Add `PDS_PASSWORD` on GitHub again, run the workflow, delete it. The signing key
can't be changed this way: the workflow never replaces an existing one.

## Upgrading Cirrus

It's beta software, so the version is pinned. Read the
[changelog](https://github.com/ascorbic/cirrus/blob/main/packages/pds/CHANGELOG.md),
run `npm install --save-exact @getcirrus/pds@latest` here, merge, and run the
workflow.

## Backup

All posts and follows, as one file (images not included):

```sh
curl -o jan.car 'https://jan.hrmnn.net/xrpc/com.atproto.sync.getRepo?did=did:web:jan.hrmnn.net'
```
