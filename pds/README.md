# jan.hrmnn.net: the Bluesky account's own server

The personal Bluesky account **`@jan.hrmnn.net`** lives on its own server (a
*PDS*), a Cloudflare Worker running [Cirrus](https://github.com/ascorbic/cirrus).
It's the counterpart of `@janh@hrmnn.net` on the Fediverse (`worker/`). The work
account `@hrmnn.net` isn't affected; it stays on Bluesky's servers.

- `index.ts` is Cirrus as is, except that `jan.hrmnn.net/` redirects to the
  notes.
- Posts live in the Worker's Durable Object, images in the R2 bucket
  `hrmnn-net-pds-blobs`.
- The account's identity is `did:web:jan.hrmnn.net`. It doesn't depend on
  Bluesky's directory, but it's **permanent**: another hostname means a new
  account.

It's deployed by hand, not by CI. It rarely changes, and an unrelated push to the
site shouldn't restart it. CI only checks that it builds.

## Setup (one-time)

Do this on your own computer, never in a cloud session, since it creates the
account's keys. Needs Node 22.

1. In the Cloudflare dashboard, enable **R2** (free tier, but it asks for a
   payment method).
2. Run the wizard:

   ```sh
   cd pds
   npm ci
   npx wrangler login
   npx pds init
   ```

   Answer *No* to migrating an account, and accept the values already filled in.
   Choose a password and **save the signing key** in a password manager:
   Cloudflare never shows it again. Skip the email. Say *Yes* to pushing the
   secrets and to deploying.
3. Check it:

   ```sh
   curl https://jan.hrmnn.net/xrpc/_health               # {"status":"ok",...}
   curl https://jan.hrmnn.net/.well-known/atproto-did    # did:web:jan.hrmnn.net
   ```

4. Create the profile and announce the server to Bluesky:

   ```sh
   npx pds activate         # already active; offers to create the profile
   npx pds emit-identity
   ```

5. Commit the change to `wrangler.jsonc` (the domain route and the *public* key).
   The secrets are in `pds/.dev.vars`, which git ignores.
6. On [bsky.app](https://bsky.app), sign in with the hosting provider set to
   *Custom*, `https://jan.hrmnn.net`. Upload the avatar
   (`assets/profile-pic-web.png`).

Don't run `pds init` again afterwards: it adds the domain route a second time. To
change the password, use `npx pds secret password`.

`jan.hrmnn.net` gets a DNS record of its own, so Fastmail's wildcard no longer
covers it: mail to `<anything>@jan.hrmnn.net` stops arriving.

## Upgrading Cirrus

It's beta software, so the version is pinned. Read the
[changelog](https://github.com/ascorbic/cirrus/blob/main/packages/pds/CHANGELOG.md),
then:

```sh
npm install --save-exact @getcirrus/pds@latest
npm run check && npm run deploy
```

## Backup

All posts and follows, as one file (images not included):

```sh
curl -o jan.car 'https://jan.hrmnn.net/xrpc/com.atproto.sync.getRepo?did=did:web:jan.hrmnn.net'
```
