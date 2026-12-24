#!/usr/bin/env python3
"""Render the blog. Each `posts/YYYY-MM-DD-slug.md` becomes a post record
(`notes/YYYY-MM-DD-slug/post.json`, all of them in `notes/feed.json`), and
everything else is rendered from the records: an h-entry permalink page at
`notes/YYYY-MM-DD-slug/index.html`, an h-feed index at `notes/index.html`, an
RSS feed at `notes/feed.xml`, and the ActivityPub documents (activitypub.py).

Emits IndieWeb microformats2 markup (h-card on the home page, h-entry here) so
the notes are machine-readable to feed readers and other consumers. Reuses the
Jinja environment and output normalisation from `render.py` so blog pages come
out identical in style to the rest of the site.
"""
import argparse
import hashlib
import html
import json
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from datetime import date, datetime, time
from email.utils import format_datetime
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import yaml
from markupsafe import Markup

import activitypub
from common import load_ctx, strip_html
from personal import Profile
from render import finalize_doc, make_env, md_to_html

BASE_URL = 'https://hrmnn.net'
FILENAME_RE = re.compile(r'(\d{4})-(\d{2})-(\d{2})-(.+)\.md$')
BULLET_RE = re.compile(r'[-*]\s')
ORDERED_RE = re.compile(r'\d+\.\s')
ORDERED_PREFIX_RE = re.compile(r'^\d+\.\s*')
TRAILING_BREAKS_RE = re.compile(r'(?:<br>)+$')
BLOCK_START_RE = re.compile(r'<(?:p|h\d|blockquote|ul|ol)\b[^>]*>')
FEED_URL = f'{BASE_URL}/notes/feed.json'
RSS_URL = f'{BASE_URL}/notes/feed.xml'
BLUESKY_HANDLE = 'jan.hrmnn.net'  # the notes are posted there too (worker/bluesky.ts)
ATOM_NS = 'http://www.w3.org/2005/Atom'
AUTHOR = {'name': 'Jan Hermann', 'url': BASE_URL, 'avatar': f'{BASE_URL}/profile-pic-web.png'}
FEED_HEADERS = """\
/notes/feed.json
  Content-Type: application/feed+json
  Access-Control-Allow-Origin: *
/notes/*/post.json
  Access-Control-Allow-Origin: *
"""


def join_paragraph(lines):
    """Join a paragraph's lines into one string. Lines are soft-wrapped by
    default (joined with a space), so a paragraph can be reflowed in the source
    without changing the output. A line ending in a backslash is CommonMark's
    hard line break: it becomes a literal `<br>`, which lets a note keep a
    deliberate line structure (a list-like stanza, an aphorism per line) without
    turning it into a `<ul>`. Trailing spaces are deliberately not the marker —
    they're invisible and editors strip them."""
    out = ''
    for ln in lines:
        ln = ln.strip()
        if ln.endswith('\\'):
            out += ln[:-1].rstrip() + '<br>'
        else:
            out += ln + ' '
    return TRAILING_BREAKS_RE.sub('', out.strip())


def md_blocks_to_html(text):
    """Turn a Markdown post body into HTML. Block-level only (paragraphs,
    headings, lists, blockquotes); inline spans (links, emphasis, code, smart
    quotes) reuse `render.py`'s `md_to_html`. Deliberately tiny and
    dependency-free, matching the site's house-style regex Markdown."""
    out = []
    for block in re.split(r'\n\s*\n', text.strip()):
        lines = [ln for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        if all(ln.lstrip().startswith('#') for ln in lines):
            for ln in lines:
                level = len(ln) - len(ln.lstrip('#'))
                tag = f'h{min(level + 1, 6)}'
                out.append(f'<{tag}>{md_to_html(ln.lstrip("# ").strip())}</{tag}>')
        elif all(ln.lstrip().startswith('>') for ln in lines):
            inner = join_paragraph(ln.lstrip().lstrip('>') for ln in lines)
            out.append(f'<blockquote><p>{md_to_html(inner)}</p></blockquote>')
        elif all(BULLET_RE.match(ln.lstrip()) for ln in lines):
            items = ''.join(
                f'<li>{md_to_html(ln.lstrip()[2:].strip())}' for ln in lines
            )
            out.append(f'<ul>{items}</ul>')
        elif all(ORDERED_RE.match(ln.lstrip()) for ln in lines):
            items = ''.join(
                f'<li>{md_to_html(ORDERED_PREFIX_RE.sub("", ln.lstrip()))}'
                for ln in lines
            )
            out.append(f'<ol>{items}</ol>')
        else:
            out.append(f'<p>{md_to_html(join_paragraph(lines))}')
    return '\n'.join(out)


def extract_leading_title(body):
    """When a post carries no explicit `title` metadata, promote a leading
    level-1 Markdown heading (`# ...`) to the post title and strip it from the
    body, so a note can name itself inline instead of in front matter. Only a
    single leading `#` qualifies (a level-1 heading); `##`+ are section headings
    and stay in the body. Returns (title, body) with the heading removed, or
    (None, body) unchanged when the first content isn't a level-1 heading."""
    lines = body.split('\n')
    i = 0
    while i < len(lines) and not lines[i].strip():
        i += 1  # skip any blank lines before the first content
    if i == len(lines):
        return None, body
    first = lines[i].strip()
    if not first.startswith('#') or first.startswith('##'):
        return None, body
    title = first.lstrip('#').strip()
    if not title:
        return None, body
    return title, '\n'.join(lines[i + 1:])


# Metadata that isn't part of the post itself. `pinned` was called
# `fediverse_pinned` for a while, so that's in the history.
ACCOUNT_META = {'pinned', 'fediverse_pinned', 'fediverse_version'}


def split_front_matter(text):
    """A post file's metadata and body. The optional YAML front matter takes
    `title`, `pinned: true` to pin the post to the top of the notes page and to the
    profile on the Fediverse and Bluesky (which shows only the newest one), and
    `fediverse_version: 2` (3, ...) to delete it on the Fediverse and send it anew."""
    if not text.startswith('---\n'):
        return {}, text
    _, front_matter, body = text.split('---\n', 2)
    return yaml.safe_load(front_matter) or {}, body


def git(*args):
    """Run git; None if it's missing or fails, with a warning.

    `safe.directory=*` defuses git's dubious-ownership guard, which otherwise
    aborts when the checkout is owned by a different user than the render
    process (common in containers)."""
    try:
        proc = subprocess.run(['git', '-c', 'safe.directory=*', *args], capture_output=True, text=True)
    except FileNotFoundError:
        # git missing entirely (e.g. not installed in the render image): this is
        # a real misconfiguration, not an untracked post, so make it loud.
        print('warning: git not found; posts lose their timestamps', file=sys.stderr)
        return None
    if proc.returncode != 0:
        # Not a git repo (e.g. REST-tarball checkout) or another git error.
        print(f'warning: git {args[0]} failed: {proc.stderr.strip()}', file=sys.stderr)
        return None
    return proc.stdout


def git_dates(path):
    """When `path` was first committed and last edited (git author dates), as
    ISO-8601 strings, or (None, None) if the file isn't tracked yet (e.g. a
    brand-new post in local dev, or git history unavailable). The last date
    drives dt-updated, which surfaces the visible "updated …" badge on an edited
    post. Changing only ACCOUNT_META isn't an edit. Needs full history at
    render time (CI checks out with fetch-depth: 0) and git present in the render
    image — without git, checkout falls back to a REST tarball with no .git and
    every post would silently lose its timestamps."""
    log = git('log', '--format=%H %aI', '--', str(path))
    if not log:
        return None, None  # tracked repo but file not committed yet (local dev)
    commits = [line.split() for line in log.splitlines()]  # newest first

    def content(commit):
        text = git('show', f'{commit}:./{path}')
        if text is None:
            return None
        meta, body = split_front_matter(text)
        return {k: v for k, v in meta.items() if k not in ACCOUNT_META}, body.strip()

    contents = [content(commit) for commit, _ in commits] if len(commits) > 1 else []
    edited = next((date for (_, date), new, old in zip(commits, contents, contents[1:]) if new != old), None)
    first = commits[-1][1]
    return first, edited or first


def publication_date(day, first_commit):
    """When a post was published, as a full ISO-8601 timestamp. The day is the
    one in the filename, which the author chose and the permalink carries. The
    time comes from the first commit when that commit falls on the same day, so
    a post committed as it's written gets its real time. A post committed on a
    later day (backfilled, or not committed yet in local dev) gets midnight
    Berlin time on its own day, rather than the day it happened to be committed."""
    if first_commit and datetime.fromisoformat(first_commit).date() == day:
        return first_commit
    return datetime.combine(day, time(), ZoneInfo('Europe/Berlin')).isoformat()


def parse_post(path):
    """Read one `posts/YYYY-MM-DD-slug.md` into its post record (see
    `post_record`). Everything else about the post derives from the record."""
    meta, body = split_front_matter(path.read_text())
    m = FILENAME_RE.search(path.name)
    if not m:
        sys.exit(f'error: post filename must be YYYY-MM-DD-slug.md: {path.name}')
    year, month, day, _slug = m.groups()
    # The permalink is the full filename stem (date + slug), e.g.
    # /notes/2026-05-05-consciousness/, so the date lives in the URL too.
    canonical = f'{BASE_URL}/notes/{path.stem}/'
    # Timestamps come from git: the first commit pins the publication time (see
    # publication_date). When a later one changed the text, the last such
    # edit's time becomes date_modified, which drives the page's "updated" badge and an Update to followers.
    first_commit, last_commit = git_dates(path)
    published = publication_date(date(int(year), int(month), int(day)), first_commit)
    updated = last_commit if first_commit and last_commit != first_commit else None
    # Optional: a post with a title is an article, one without is a note (a
    # short, status-style post). An explicit `title:` in front matter wins;
    # otherwise a leading level-1 heading in the body is promoted to the title
    # (and dropped from the body).
    version = meta.get('fediverse_version', 1)
    if type(version) is not int or version < 1:
        sys.exit(f'error: fediverse_version must be a whole number from 1: {path.name}')
    title = meta.get('title')
    if title is None:
        title, body = extract_leading_title(body)
    return post_record(
        canonical,
        title,
        md_blocks_to_html(body),
        published,
        updated,
        activitypub.note_id(path.stem, version),
        meta.get('pinned', False),
    )


def display_date(timestamp):
    return datetime.fromisoformat(timestamp).strftime('%-d %B %Y')


def bluesky_key(record):
    """The key of a note's Bluesky post, which the Worker derives from the note
    (recordKey in worker/bluesky.ts; the same example is tested there), so the
    page can link the post before it exists.

    >>> bluesky_key({'id': 'https://hrmnn.net/notes/2026-09-10-agent-virus/',
    ...              'date_published': '2026-09-10T22:45:53+02:00'})
    '3mv6wawa3gdk3'
    """
    digest = hashlib.sha256(record['id'].encode()).digest()
    seconds = int(datetime.fromisoformat(record['date_published']).timestamp())
    micros = seconds * 1_000_000 + int.from_bytes(digest[:4], 'big') % 1000
    bits = micros << 10 | int.from_bytes(digest[4:8], 'big') % 1024
    return ''.join('234567abcdefghijklmnopqrstuvwxyz'[bits >> 5 * i & 31] for i in reversed(range(13)))


def page(record):
    """What the page templates see for a post: the record's values, plus
    display-only forms computed from them. Nothing here comes from anywhere
    but the record."""
    path = urlsplit(record['url']).path
    return {
        'record': record,
        'segment': path.strip('/').split('/')[-1],
        # Relative permalink for in-page links and u-url, so navigation works on
        # any deployment (production, Cloudflare preview, local); the canonical
        # absolute URL is next.
        'url': path,
        'canonical': record['url'],
        # The post's ActivityStreams Note, advertised from the page via
        # <link rel="alternate">.
        'note_url': record['_activitypub']['note'],
        # Where to comment on Bluesky, and where the comments to show are.
        'bluesky_url': f'https://bsky.app/profile/{BLUESKY_HANDLE}/post/{bluesky_key(record)}',
        'comments_url': activitypub.comments_url(path.strip('/').split('/')[-1]),
        # The templates omit p-name when absent so microformats2 parsers treat
        # the post as a note.
        'title': record.get('title'),
        'datetime': record['date_published'],
        'date_display': display_date(record['date_published']),
        'updated': record.get('date_modified'),
        'updated_display': (
            display_date(record['date_modified']) if record.get('date_modified') else None
        ),
        'content_html': Markup(record['content_html']),
        'pinned': record['_activitypub'].get('pinned', False),
    }


def html_to_text(content_html):
    """Plain text of a post's HTML, for channels that don't take HTML (e.g. a
    Bluesky post): block starts become paragraph breaks, list items dashes,
    <br> a newline."""
    text = re.sub(r'<br\s*/?>', '\n', content_html)
    text = BLOCK_START_RE.sub('\n\n', text)
    text = re.sub(r'<li\b[^>]*>', '\n- ', text)
    text = html.unescape(strip_html(text))
    return re.sub(r'\n{3,}', '\n\n', text).strip()


def post_record(canonical, title, content_html, published, updated, note_url, pinned):
    """A post as a protocol-neutral record, written to notes/<segment>/post.json
    and collected in notes/feed.json. Every published form derives from it: the
    page, the ActivityPub Note (activitypub.py), and the Bluesky post
    (worker/bluesky.ts). The Worker announces changes by comparing these records.

    Shaped as a JSON Feed 1.1 item (https://jsonfeed.org/version/1.1), so the
    collection doubles as a feed for readers. What only one channel needs goes
    in an underscore extension, as JSON Feed allows."""
    record = {'id': canonical, 'url': canonical}
    if title:
        record['title'] = title
    record['content_html'] = content_html
    record['content_text'] = html_to_text(content_html)
    record['date_published'] = published
    if updated:
        record['date_modified'] = updated
    # Who may quote it there. In the record, so that a change is announced.
    record['_activitypub'] = {'note': note_url, 'quotes': 'anyone'}
    if pinned:
        record['_activitypub']['pinned'] = True
    return record


def feed(records):
    """notes/feed.json: every post record, newest first, as a JSON Feed."""
    return {
        'version': 'https://jsonfeed.org/version/1.1',
        'title': 'Jan Hermann · Notes',
        'home_page_url': f'{BASE_URL}/notes/',
        'feed_url': FEED_URL,
        'language': 'en',
        'authors': [AUTHOR],
        'items': records,
    }


def rss(feed):
    """notes/feed.xml: the JSON Feed as RSS 2.0, for readers that don't take
    JSON Feed. RSS rather than Atom because it lets an item go without a title,
    as untitled notes do."""
    ET.register_namespace('atom', ATOM_NS)
    root = ET.Element('rss', version='2.0')
    channel = ET.SubElement(root, 'channel')

    def add(parent, tag, text, **attrs):
        ET.SubElement(parent, tag, attrs).text = text

    add(channel, 'title', feed['title'])
    add(channel, 'link', feed['home_page_url'])
    add(channel, 'description', 'Notes by Jan Hermann.')
    add(channel, 'language', feed['language'])
    add(channel, f'{{{ATOM_NS}}}link', None, rel='self', type='application/rss+xml', href=RSS_URL)
    for record in feed['items']:
        item = ET.SubElement(channel, 'item')
        if 'title' in record:
            add(item, 'title', record['title'])
        add(item, 'link', record['url'])
        add(item, 'guid', record['id'])
        add(item, 'pubDate', format_datetime(datetime.fromisoformat(record['date_published'])))
        add(item, 'description', record['content_html'])
    return ET.tostring(root, encoding='utf-8', xml_declaration=True) + b'\n'


def write_json(obj, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def render_to(env, template_name, ctx, dest):
    doc = finalize_doc(env.get_template(template_name).render(ctx), template_name)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(doc)


def main(argv):
    p = argparse.ArgumentParser()
    p.add_argument('posts_dir', type=Path)
    # The static context files, for the accounts' profile (personal.py). The
    # blog pages only need constant author info.
    p.add_argument('ctx', nargs='*', type=Path)
    p.add_argument('--generated')
    p.add_argument('-o', dest='outdir', type=Path, required=True)
    # The federation host's files (ap.hrmnn.net, see activitypub.py).
    p.add_argument('--ap-out', type=Path, required=True)
    a = p.parse_args(argv)

    now = (
        datetime.now()
        .replace(microsecond=0)
        .astimezone(ZoneInfo('Europe/Berlin'))
        .isoformat()
    )
    settings = {'now': now, 'generated': a.generated}

    # First the records, newest first: they are the source for everything
    # below. Then the pages, the feeds and the ActivityPub documents (plus the
    # actor), all derived from them, and the content types that go with them.
    records = sorted(
        (parse_post(f) for f in a.posts_dir.glob('*.md')),
        key=lambda r: datetime.fromisoformat(r['date_published']),
        reverse=True,
    )
    posts = [page(r) for r in records]
    for post in posts:
        write_json(post['record'], a.outdir / 'notes' / post['segment'] / 'post.json')
    json_feed = feed(records)
    write_json(json_feed, a.outdir / 'notes' / 'feed.json')
    (a.outdir / 'notes' / 'feed.xml').write_bytes(rss(json_feed))

    env = make_env('templates/post.html.in')  # HTML env, shared with the index
    for post in posts:
        render_to(
            env,
            'templates/post.html.in',
            {'post': post, 'settings': settings},
            a.outdir / 'notes' / post['segment'] / 'index.html',
        )
    render_to(
        env,
        'templates/blog.html.in',
        {
            # Pinned posts first, each group still newest first (the sort is
            # stable). The feeds stay chronological.
            'posts': sorted(posts, key=lambda p: not p['pinned']),
            'settings': settings,
            'fediverse': {'handle': activitypub.HANDLE, 'actor': activitypub.ACTOR_URL},
            'bluesky': BLUESKY_HANDLE,
        },
        a.outdir / 'notes' / 'index.html',
    )

    activitypub.write_all(records, Profile(load_ctx(a.ctx)['personal']), a.outdir, a.ap_out, a.outdir / 'notes' / 'feed.json')
    (a.outdir / '_headers').write_text(FEED_HEADERS + activitypub.SITE_HEADERS)
    print(f'rendered {len(posts)} post(s) + blog index + feeds + ActivityPub', file=sys.stderr)


if __name__ == '__main__':
    main(sys.argv[1:])
