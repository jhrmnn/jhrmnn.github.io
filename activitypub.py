"""The site's ActivityPub documents, written as static files at build time.

Everything a remote server *reads* is a build artifact: the actor, WebFinger,
the outbox and one Note per post. Notes are derived from the protocol-neutral
post records (post.json, see posts.py), the same records the HTML pages show.
The Worker (worker/) handles only what can't be static: receiving messages at
the inbox and sending Create/Update/Delete to followers when the records change.

A post's Note lives next to its page at notes/<segment>/note.json. The page
advertises it with <link rel="alternate" type="application/activity+json">, so
pasting the page URL into a Mastodon search still resolves to the Note. The
`_headers` file gives these .json files the ActivityPub content type, which
Mastodon requires.
"""
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

from render import md_to_html

BASE_URL = 'https://hrmnn.net'
DOMAIN = 'hrmnn.net'
USERNAME = 'hrmnn.net'  # the handle is @hrmnn.net@hrmnn.net
ACTOR_URL = f'{BASE_URL}/ap/actor.json'
KEY_ID = f'{ACTOR_URL}#main-key'
INBOX_URL = f'{BASE_URL}/ap/inbox'
OUTBOX_URL = f'{BASE_URL}/ap/outbox.json'
FOLLOWERS_URL = f'{BASE_URL}/ap/followers'
AS_CONTEXT = 'https://www.w3.org/ns/activitystreams'
SECURITY_CONTEXT = 'https://w3id.org/security/v1'
AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'
AP_CONTENT_TYPE = 'application/activity+json'
# The public half of the signing key. Committed (it's public); the private half
# is a Cloudflare secret and never touches the repo. See worker/README.md.
PUBLIC_KEY_PATH = Path('ap_public.pem')
# Profile links shown as metadata fields on the actor, in this order. Keys of
# `contact` in data/cv.yaml.
PROFILE_FIELDS = ['URL', 'GitHub', 'Bluesky', 'ORCID']
FIELD_LABELS = {'URL': 'Website'}

# Lines for _site/_headers (written by posts.py).
HEADERS = f"""\
/ap/*.json
  Content-Type: {AP_CONTENT_TYPE}
  Access-Control-Allow-Origin: *
/notes/*/note.json
  Content-Type: {AP_CONTENT_TYPE}
  Access-Control-Allow-Origin: *
/.well-known/webfinger
  Content-Type: application/jrd+json
  Access-Control-Allow-Origin: *
"""


def note(record):
    """The AS2 Note for a post record (a JSON Feed item, see posts.py). Its `id`
    is the static note.json the record links to; `url` is the human page, which
    is what Mastodon links to. A title, when present, leads the content, since a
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


def absolutize(html):
    """Profile HTML is shown on other servers: make site-relative links absolute."""
    return re.sub(r'href="([#/][^"]*)"', lambda m: f'href="{BASE_URL}/{m[1].lstrip("/")}"', html)


def summary(ctx):
    """The first sentence of the homepage bio."""
    bio = ' '.join(ctx['bio'].split())
    first = re.split(r'(?<=\.)\s', bio, maxsplit=1)[0]
    return f'<p>{absolutize(md_to_html(first))}</p>'


def profile_fields(ctx):
    fields = []
    for key in PROFILE_FIELDS:
        if key not in ctx.get('contact', {}):
            continue
        value, prefix = ctx['contact'][key]
        href = f'{prefix}{value}'
        fields.append({
            'type': 'PropertyValue',
            'name': FIELD_LABELS.get(key, key),
            'value': f'<a href="{href}" rel="me nofollow noopener" target="_blank">{value}</a>',
        })
    return fields


def actor(ctx, public_key_pem):
    obj = {
        '@context': [AS_CONTEXT, SECURITY_CONTEXT],
        'id': ACTOR_URL,
        'type': 'Person',
        'preferredUsername': USERNAME,
        'name': 'Jan Hermann',
        'summary': summary(ctx),
        'url': BASE_URL,
        'inbox': INBOX_URL,
        'outbox': OUTBOX_URL,
        'followers': FOLLOWERS_URL,
        'manuallyApprovesFollowers': False,
        'discoverable': True,
        'icon': {
            'type': 'Image',
            'mediaType': 'image/png',
            'url': f'{BASE_URL}/profile-pic-web.png',
        },
        'attachment': profile_fields(ctx),
    }
    if public_key_pem:
        obj['publicKey'] = {'id': KEY_ID, 'owner': ACTOR_URL, 'publicKeyPem': public_key_pem}
    return obj


def webfinger():
    # A single account, so the answer doesn't depend on ?resource= and can be a
    # static file.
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
    """Where the file for one of our absolute URLs lives under the output dir."""
    return urlsplit(url).path.lstrip('/')


def write_all(records, ctx, outdir):
    """Write every ActivityPub document for the post `records` (newest first)
    under `outdir`."""
    notes = [note(r) for r in records]
    for obj in notes:
        write_json(obj, outdir / site_path(obj['id']))
    write_json(outbox(notes), outdir / 'ap' / 'outbox.json')
    if PUBLIC_KEY_PATH.exists():
        pem = PUBLIC_KEY_PATH.read_text().strip() + '\n'
    else:
        pem = None
        print(f'warning: {PUBLIC_KEY_PATH} missing; actor has no publicKey', file=sys.stderr)
    write_json(actor(ctx, pem), outdir / 'ap' / 'actor.json')
    write_json(webfinger(), outdir / '.well-known' / 'webfinger')
