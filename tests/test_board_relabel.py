"""Venture-board rows listed under an acquired startup's name are renamed to the employer.

2026-12-01: IBM's PM interns reached the queue as "Instana", Microsoft's as "Yammer" and
"Swiftkey", HPE's as "Nimble Storage". The apply links went to the acquirer's careers
site, the old names never resolved to a rated company, and the roles sat unrated.

Run locally:  python3 -m pytest tests/test_board_relabel.py -q
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from radar import poll  # noqa: E402
from radar.tiers import host_employer  # noqa: E402

CACHE = {
    "ibm": {"company": "IBM", "band": 1, "needs_resolution": False},
    "rockwellautomation": {"company": "Rockwell Automation ✓", "band": 3, "needs_resolution": False},
    "smallco": {"company": "SmallCo", "band": 4, "needs_resolution": False},
    "pendingco": {"company": "PendingCo", "band": 2, "needs_resolution": True},
}
HAND = {"careers.hpe.com": "Hewlett Packard Enterprise"}


def _row(company, url, source="getro:8672"):
    return {"company": company, "title": "Product Manager Intern", "url": url, "source": source}


def test_board_row_takes_the_rated_employer_its_link_belongs_to():
    assert host_employer(_row("Instana", "https://careers.ibm.com/careers/JobDetail?jobId=1"), CACHE) == "IBM"


def test_workday_tenant_names_the_employer_and_badges_are_stripped():
    r = _row("Plex Systems, Inc.", "https://rockwellautomation.wd1.myworkdayjobs.com/x/job/1")
    assert host_employer(r, CACHE) == "Rockwell Automation"


def test_hand_map_covers_hosts_the_cache_cannot_name():
    assert host_employer(_row("Nimble Storage", "https://careers.hpe.com/us/en/job/1"), CACHE, HAND) \
        == "Hewlett Packard Enterprise"


def test_nothing_is_guessed():
    for r in (
        _row("Instana", "https://careers.ibm.com/job/1", source="github:jobright-ai/x"),  # not a board
        _row("IBM", "https://careers.ibm.com/job/1"),                    # label already right
        _row("IBM Research", "https://careers.ibm.com/job/1"),           # a division, not a mislabel
        _row("Acme", "https://job-boards.greenhouse.io/ibm/jobs/1"),     # shared ATS names nobody
        _row("Acme", "https://careers.smallco.com/job/1"),               # rated T4
        _row("Acme", "https://careers.pendingco.com/job/1"),             # never resolved
        _row("Acme", "https://careers.unknownco.com/job/1"),
        _row("Acme", ""),
    ):
        assert host_employer(r, CACHE, HAND) is None, r


def test_rename_keeps_the_old_label_and_carries_the_seen_stamp():
    r = _row("Instana", "https://careers.ibm.com/careers/JobDetail?jobId=1")
    old_id = poll.pid(r)
    seen = {old_id: 1790000000}
    assert poll.relabel_board_rows([r], seen, CACHE) == 1
    assert (r["company"], r["listed_as"]) == ("IBM", "Instana")
    assert seen[poll.pid(r)] == 1790000000        # not re-ingested as a new posting
    assert poll.relabel_board_rows([r], seen, CACHE) == 0   # second pass is a no-op


def test_a_never_seen_board_row_is_renamed_and_stays_new():
    r = _row("Instana", "https://careers.ibm.com/careers/JobDetail?jobId=2")
    seen = {}
    assert poll.relabel_board_rows([r], seen, CACHE) == 1 and seen == {}
