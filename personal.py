"""The profile of the personal accounts, @janh@hrmnn.net on the Fediverse and
@jan.hrmnn.net on Bluesky, from `personal` in data/cv.yaml.

The Fediverse gets it as part of the actor (activitypub.py). For Bluesky it's
written to ap.hrmnn.net/profile.json, which the Worker compares with the profile
on the account's server (worker/bluesky.ts)."""
import base64
import hashlib
import mimetypes
from pathlib import Path

ASSETS_DIR = Path('assets')


def blob_cid(data):
    """The id Bluesky gives a file: a CIDv1 (raw, SHA-256) in base32.

    >>> blob_cid(b'')
    'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    """
    cid = b'\x01\x55\x12\x20' + hashlib.sha256(data).digest()
    return 'b' + base64.b32encode(cid).decode().lower().rstrip('=')


class Profile:
    def __init__(self, personal):
        self.name = personal['name']
        self.pronouns = personal.get('pronouns')
        self.links = personal.get('links', [])
        self.bio = personal['bio']
        self.work_handles = personal['work_handles']
        self.picture = ASSETS_DIR / personal['picture']
        self.picture_type, _ = mimetypes.guess_type(self.picture.name)
        self.picture_data = self.picture.read_bytes()

    def bluesky(self, picture_path, records):
        """profile.json. `picture_path` is where the picture is on ap.; the pinned
        post is the newest pinned one, since Bluesky has room for one."""
        return {
            'name': self.name,
            'pronouns': self.pronouns,
            'bio': self.bio.replace('WORKHANDLE', self.work_handles['bluesky']),
            'links': self.links,
            'picture': {
                'path': picture_path,
                'cid': blob_cid(self.picture_data),
                'type': self.picture_type,
                'size': len(self.picture_data),
            },
            'pinned': next((r['url'] for r in records if r['_activitypub'].get('pinned')), None),
        }
