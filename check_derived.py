#!/usr/bin/env python3
"""Check that a freshly fetched derived dataset hasn't regressed.

`fetch.py` rebuilds `build/derived.json` from live sources, which can degrade:
an API hiccup, a soft block, a deleted Zotero item, or a recount can drop
publications, rewrite bibliographic data, or report lower counts than what was
last published. This compares the new dataset against the published `derived`
artifact for the most recent default-branch commit the run descends from (the
previous `main` commit on `main`, the fork point on a PR branch) and exits
non-zero if a tracked item disappeared (references are guarded by their total
count, so a preprint→published DOI change passes but a net deletion fails), an
identity field changed, or a count that should only grow went down. Grading
against the default-branch ancestor — rather
than the current branch's own latest artifact — means a PR is checked against
published `main` state, not against its own in-progress commits. Running it at
the end of the fetch job means a regression aborts before the artifact is
uploaded.
"""

import argparse
import json
import os
import sys
from pathlib import Path

import requests

import reuse_data
from common import title_key

# Reference fields that identify a publication and must stay stable once
# published. Volatile fields (cited_by is checked separately as a count; URL and
# the GitHub-sourced software description/language change legitimately) are
# intentionally excluded.
REF_IDENTITY_FIELDS = ('title', 'author', 'issued', 'container-title')

# Google Scholar citation counts wobble run-to-run as the index re-dedupes, so a
# small dip is noise, not a regression. Tolerate a decrease within both a few
# citations (covers low-count papers, where 1% rounds below one citation) and 1%
# of the baseline; a larger collapse still fails.
CITATION_ABS_TOL = 3
CITATION_REL_TOL = 0.01

# GitHub stars are not truly monotonic: users unstar, and GitHub prunes stars
# from spam/deleted accounts, so a small dip is normal churn rather than a fetch
# regression (e.g. an API hiccup returning a stale low count). Tolerate a
# decrease within both a few stars and 2% of the baseline; a larger collapse,
# which would signal a genuinely bad fetch, still fails.
STARS_ABS_TOL = 5
STARS_REL_TOL = 0.02


def load_baseline():
    """Published derived data for the most recent default-branch ancestor of the
    current run, or None when there's nothing to compare against."""
    try:
        return json.loads(reuse_data.baseline_derived_bytes())
    except (requests.exceptions.RequestException, LookupError, KeyError, ValueError):
        return None


def scholar_value(derived):
    return (
        (derived.get('custom_data') or {}).get('scholar_citations', {}).get('value', {})
    )


def refs_by_id(derived):
    # Join on the canonical DOI/handle, the identifier stable across runs and
    # across the id->citation-key migration (older artifacts carry it in `id`,
    # newer ones in `canonical-doi`).
    return {
        (r.get('canonical-doi') or r['id']): r for r in derived.get('references', [])
    }


def check(old, new):  # noqa: C901
    """Return a list of human-readable regression reasons (empty when clean)."""
    problems = []

    def removed(kind, old_keys, new_keys):
        for k in old_keys:
            if k not in new_keys:
                problems.append(f'{kind} removed: {k}')

    def decreased(kind, key, old_val, new_val, abs_tol=0, rel_tol=0.0):
        # Only compare when both runs reported a number; a value going missing is
        # treated as a transient gap (e.g. a Crossref 429), not a decrease. A drop
        # within the tolerance (default none) is noise, not a regression.
        if isinstance(old_val, int) and isinstance(new_val, int):
            drop = old_val - new_val
            if drop > max(abs_tol, rel_tol * old_val):
                problems.append(f'{kind} decreased: {key} {old_val} -> {new_val}')

    # software: repos are append-only; stars grow apart from minor unstar churn.
    old_sw, new_sw = old.get('software', {}), new.get('software', {})
    removed('software', old_sw, new_sw)
    for repo, info in old_sw.items():
        if repo in new_sw:
            decreased(
                'stars',
                repo,
                info.get('stars'),
                new_sw[repo].get('stars'),
                STARS_ABS_TOL,
                STARS_REL_TOL,
            )

    # references: keyed by canonical DOI. A publication's DOI legitimately
    # changes when a preprint becomes the published version (the arXiv DOI gives
    # way to the journal one), so an individual key disappearing is a replacement,
    # not a loss, as long as the list didn't get shorter. Guard the Zotero
    # reference *count* instead -- a genuine deletion drops it, and needs a manual
    # dispatch (where this check is continue-on-error) to publish through -- while
    # still checking identity and cited_by for every DOI carried over.
    old_refs, new_refs = refs_by_id(old), refs_by_id(new)
    decreased(
        'reference count',
        'references',
        len(old.get('references', [])),
        len(new.get('references', [])),
    )
    for doi, ref in old_refs.items():
        new_ref = new_refs.get(doi)
        if new_ref is None:
            continue
        for field in REF_IDENTITY_FIELDS:
            if ref.get(field) != new_ref.get(field):
                problems.append(f'reference {doi} field changed: {field}')
        decreased(
            'cited_by',
            doi,
            ref.get('cited_by'),
            new_ref.get('cited_by'),
            CITATION_ABS_TOL,
            CITATION_REL_TOL,
        )

    # n_reviews: monotonic.
    decreased('n_reviews', 'n_reviews', old.get('n_reviews'), new.get('n_reviews'))

    # Google Scholar citations: titles append-only, counts only grow. Skip when
    # Scholar data is absent in the new run (Scholar unreachable), same as WoS.
    # Pair titles by title_key: Scholar re-cases titles on its own ("Python
    # Simulations of Chemistry" -> "Python simulations of chemistry"), which is
    # not a removal.
    old_sc, new_sc = scholar_value(old), scholar_value(new)
    if new_sc:
        new_by_key = {title_key(t): c for t, c in new_sc.items()}
        for title, count in old_sc.items():
            key = title_key(title)
            if key not in new_by_key:
                problems.append(f'scholar citation removed: {title}')
                continue
            decreased(
                'scholar citation',
                title,
                count,
                new_by_key[key],
                CITATION_ABS_TOL,
                CITATION_REL_TOL,
            )

    return problems


def main(args):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('new', nargs='?', default='build/derived.json', type=Path)
    a = p.parse_args(args)
    new = json.loads(a.new.read_text())
    old = load_baseline()
    if old is None:
        print('no baseline derived data to compare against; skipping check')
        return
    problems = check(old, new)
    if not problems:
        print('derived-data integrity OK')
        return
    print('derived-data integrity check failed:', file=sys.stderr)
    for problem in problems:
        print(f'  - {problem}', file=sys.stderr)
    if summary := os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(summary, 'a') as f:
            f.write('### Derived-data integrity check failed\n')
            f.writelines(f'- {problem}\n' for problem in problems)
    sys.exit(1)


if __name__ == '__main__':
    main(sys.argv[1:])
