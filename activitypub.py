"""The site's ActivityPub documents, written as static files at build time.

Federation lives on its own host, ap.hrmnn.net, so the website and the
Fediverse presence can move independently. The handle is
@janh@hrmnn.net, the personal account (work is @jhrmnn@mastodon.social):
WebFinger on hrmnn.net (and identically on ap.) points to the actor on ap.
Everything with an ActivityPub id is under ap.,
because servers only trust objects on the same host as their actor:

  ap.hrmnn.net/janh/actor         the actor (profile, public key)
  ap.hrmnn.net/janh/outbox        every post as a Create
  ap.hrmnn.net/janh/featured      the pinned posts
  ap.hrmnn.net/janh/notes/<post>  each post as a Note; its `url` is the page
  ap.hrmnn.net/inbox, /janh/followers  handled by the Worker (worker/)

The account's own documents sit under its name, so another account could be
added next to it.

These are written to their own output directory (`_ap/`), which the
federation Worker serves; the website (`_site/`) only gets WebFinger. Notes are
derived from the protocol-neutral post records (post.json, see posts.py). Each
post page links its Note with <link rel="alternate">, so pasting the page URL
into a Mastodon search finds the post.
"""
import hashlib
import html
import json
import shutil
import sys
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

BASE_URL = 'https://hrmnn.net'
DOMAIN = 'hrmnn.net'
AP_URL = 'https://ap.hrmnn.net'
USERNAME = 'janh'  # the handle is @janh@hrmnn.net
HANDLE = f'@{USERNAME}@{DOMAIN}'
ACCOUNT_URL = f'{AP_URL}/{USERNAME}'
ACTOR_URL = f'{ACCOUNT_URL}/actor'
KEY_ID = f'{ACTOR_URL}#main-key'
INBOX_URL = f'{AP_URL}/inbox'
OUTBOX_URL = f'{ACCOUNT_URL}/outbox'
FOLLOWERS_URL = f'{ACCOUNT_URL}/followers'
FEATURED_URL = f'{ACCOUNT_URL}/featured'
AS_CONTEXT = 'https://www.w3.org/ns/activitystreams'
SECURITY_CONTEXT = 'https://w3id.org/security/v1'
FEATURED_CONTEXT = {'featured': {'@id': 'http://joinmastodon.org/ns#featured', '@type': '@id'}}
# Who may quote a post (https://fediverse.codeberg.page/fep/fep/044f/).
POLICY_CONTEXT = {
    'gts': 'https://gotosocial.org/ns#',
    **{
        term: {'@id': f'gts:{term}', '@type': '@id'}
        for term in ['interactionPolicy', 'canQuote', 'automaticApproval']
    },
}
AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
AP_CONTENT_TYPE = 'application/activity+json'
# The public half of the signing key. Committed (it's public); the private half
# is a Cloudflare secret and never touches the repo. See worker/README.md.
PUBLIC_KEY_PATH = Path('ap_public.pem')
# The actor's `url`, its human page. Mastodon drops a `url` on another host
# than the actor's (it would then use the actor's id, which shows JSON), so
# it's ap.'s root, which redirects to the notes page. Mastodon also verifies the
# Website field against it: the website has a rel="me" link to exactly this
# (templates/_head.html).
PROFILE_URL = f'{AP_URL}/'

WEBFINGER_HEADERS = """\
/.well-known/webfinger
  Content-Type: application/jrd+json
  Access-Control-Allow-Origin: *
"""
# Lines for the website's _site/_headers (written by posts.py).
SITE_HEADERS = WEBFINGER_HEADERS
# _ap/_headers: the ActivityPub content type, which Mastodon requires.
AP_HEADERS = WEBFINGER_HEADERS + ''.join(
    f'{path}\n  Content-Type: {AP_CONTENT_TYPE}\n  Access-Control-Allow-Origin: *\n'
    for path in [f'/{USERNAME}/actor', f'/{USERNAME}/outbox', f'/{USERNAME}/featured', f'/{USERNAME}/notes/*']
)
# Someone opening ap.hrmnn.net in a browser, e.g. from a mention of the account
# in a bio, lands on the notes page, which says how to follow. That page must
# link the actor (<link rel="alternate">, templates/_head.html): servers resolve
# the profile URL through it.
AP_REDIRECTS = f'/ {BASE_URL}/notes/ 302\n'


def note_id(segment, version=1):
    """The id (and URL) of a post's Note. A Note that was deleted can't come back
    under the same id, since servers remember it. A higher `version`
    (`fediverse_version` in the front matter) gives it a new one, so the old Note
    is deleted everywhere and the post is sent afresh."""
    return f'{ACCOUNT_URL}/notes/{segment}' + (f'-v{version}' if version > 1 else '')


def comments_url(segment):
    """Where the Worker serves the comments shown on a post's page (worker/comments.ts)."""
    return f'{ACCOUNT_URL}/comments/{segment}'


def note(record):
    """The AS2 Note for a post record (a JSON Feed item, see posts.py). Its `id`
    is the Note URL the record links to (on ap.); `url` is the human page,
    which is what Mastodon links to. A title, when present, leads the content, since a
    Note has no title field of its own."""
    content = record['content_html']
    if record.get('title'):
        content = f'<p><strong>{record["title"]}</strong></p>\n{content}'
    obj = {
        '@context': AS_CONTEXT,
        'id': record['_activitypub']['note'],
        'type': 'Note',
        'attributedTo': ACTOR_URL,
        'url': record['url'],
        'content': content,
        'published': record['date_published'],
        'to': [AS_PUBLIC],
        'cc': [FOLLOWERS_URL],
    }
    if record.get('date_modified'):
        obj['updated'] = record['date_modified']
    # Without it, Mastodon lets nobody quote the post. Each quote still has to be
    # approved, which the Worker does (worker/quotes.ts).
    if record['_activitypub'].get('quotes') == 'anyone':
        obj['@context'] = [AS_CONTEXT, POLICY_CONTEXT]
        obj['interactionPolicy'] = {'canQuote': {'automaticApproval': [AS_PUBLIC]}}
    return obj


def create(obj):
    return {
        'id': f'{obj["id"]}#create',
        'type': 'Create',
        'actor': ACTOR_URL,
        'published': obj['published'],
        'to': obj['to'],
        'cc': obj['cc'],
        'object': obj,
    }


def outbox(notes):
    return {
        '@context': AS_CONTEXT,
        'id': OUTBOX_URL,
        'type': 'OrderedCollection',
        'totalItems': len(notes),
        'orderedItems': [create(n) for n in notes],
    }


def featured(records):
    """The posts pinned to the profile (`pinned: true` in their front matter).
    Mastodon fetches these when it first loads the profile, so they show up even
    on servers where nobody follows the account."""
    items = [r['_activitypub']['note'] for r in records if r['_activitypub'].get('pinned')]
    return {
        '@context': AS_CONTEXT,
        'id': FEATURED_URL,
        'type': 'OrderedCollection',
        'totalItems': len(items),
        'orderedItems': items,
    }


def link(url, rel='nofollow noopener noreferrer'):
    """A link written the way Mastodon writes its own: the scheme sits in an
    invisible span, so it shows as `hrmnn.net` while its text is still the full
    URL. Mastodon only verifies a profile field (the green check) whose link
    text equals its href."""
    scheme, rest = url.split('://', 1)
    return f'<a href="{url}" rel="{rel}" target="_blank"><span class="invisible">{scheme}://</span>{rest}</a>'


def work_account(profile):
    """The work handle, linked."""
    handle = profile.work_handles['fediverse']
    user, server = handle.removeprefix('@').split('@')
    return f'<a href="https://{server}/@{user}" rel="nofollow noopener noreferrer" target="_blank">{handle}</a>'


def bio(profile):
    """The bio as HTML, with the work handle linked."""
    return f'<p>{html.escape(profile.bio, quote=False).replace("WORKHANDLE", work_account(profile))}</p>'


def fields(profile):
    """The table on the profile. A link is verified by the receiving server: it
    fetches the page and looks for a rel="me" link back to the profile's `url`
    (PROFILE_URL)."""
    rows = [('Website', link(url, rel='me nofollow noopener noreferrer')) for url in profile.links]
    if profile.pronouns:
        rows.append(('Pronouns', html.escape(profile.pronouns, quote=False)))
    # This account has no app, so messages to it are lost (worker/inbox.ts).
    rows.append(('Messages', work_account(profile)))
    return rows


def picture_url(profile):
    """Servers keep their copy of the picture until its URL changes, so the URL
    changes with the contents."""
    version = hashlib.sha256(profile.picture_data).hexdigest()[:8]
    return f'{ACCOUNT_URL}/{profile.picture.name}?v={version}'


def actor(profile, public_key_pem, published=None):
    """The actor. `profile` is a personal.Profile. `published` (the first post's date) is what Mastodon shows as
    "Joined"."""
    obj = {
        '@context': [AS_CONTEXT, SECURITY_CONTEXT, FEATURED_CONTEXT],
        'id': ACTOR_URL,
        'type': 'Person',
        'preferredUsername': USERNAME,
        'name': profile.name,
        'summary': bio(profile),
        'url': PROFILE_URL,
        'inbox': INBOX_URL,
        'outbox': OUTBOX_URL,
        'followers': FOLLOWERS_URL,
        'featured': FEATURED_URL,
        'manuallyApprovesFollowers': False,
        'discoverable': True,
        'icon': {
            'type': 'Image',
            'mediaType': profile.picture_type,
            'url': picture_url(profile),
        },
        'attachment': [{'type': 'PropertyValue', 'name': n, 'value': v} for n, v in fields(profile)],
    }
    if published:
        obj['published'] = published
    if public_key_pem:
        obj['publicKey'] = {'id': KEY_ID, 'owner': ACTOR_URL, 'publicKeyPem': public_key_pem}
    return obj


def webfinger():
    # A single account, so the answer doesn't depend on ?resource= and can be a
    # static file. Both hosts serve the same one: Mastodon checks WebFinger on
    # the actor's host (ap.) and on the handle's (hrmnn.net), and both must
    # name the same account and actor.
    return {
        'subject': f'acct:{USERNAME}@{DOMAIN}',
        'aliases': [ACTOR_URL, BASE_URL],
        'links': [
            {'rel': 'self', 'type': AP_CONTENT_TYPE, 'href': ACTOR_URL},
            {'rel': 'http://webfinger.net/rel/profile-page', 'type': 'text/html', 'href': BASE_URL},
        ],
    }


def write_json(obj, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def site_path(url):
    """Where the file for one of our absolute URLs lives under its output dir."""
    return urlsplit(url).path.lstrip('/')


def write_all(records, profile, site_dir, ap_dir, feed_path):
    """Write the ActivityPub documents for the post `records` (newest first) and
    the `profile` (personal.Profile):
    everything into `ap_dir`, WebFinger also into `site_dir`. `feed_path`
    (notes/feed.json, the records) is copied to ap., where the Worker's sync
    reads it, together with profile.json for Bluesky."""
    notes = [note(r) for r in records]
    for obj in notes:
        write_json(obj, ap_dir / site_path(obj['id']))
    write_json(outbox(notes), ap_dir / site_path(OUTBOX_URL))
    write_json(featured(records), ap_dir / site_path(FEATURED_URL))
    if PUBLIC_KEY_PATH.exists():
        pem = PUBLIC_KEY_PATH.read_text().strip() + '\n'
    else:
        pem = None
        print(f'warning: {PUBLIC_KEY_PATH} missing; actor has no publicKey', file=sys.stderr)
    first = min(records, key=lambda r: datetime.fromisoformat(r['date_published']), default=None)
    published = first['date_published'] if first else None
    write_json(actor(profile, pem, published), ap_dir / site_path(ACTOR_URL))
    for d in (site_dir, ap_dir):
        write_json(webfinger(), d / '.well-known' / 'webfinger')
    shutil.copyfile(feed_path, ap_dir / 'feed.json')
    picture_path = f'/{USERNAME}/{profile.picture.name}'
    (ap_dir / picture_path.lstrip('/')).write_bytes(profile.picture_data)
    write_json(profile.bluesky(picture_path, records), ap_dir / 'profile.json')
    (ap_dir / '_headers').write_text(AP_HEADERS)
    (ap_dir / '_redirects').write_text(AP_REDIRECTS)
