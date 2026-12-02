"""A role first seen while its company was unrated must still earn its alert.

2026-12-01: Uber's 2027 Product Management Intern role reached the queue three times
(jobright 11-17, APM List 11-17 and 11-21) and never alerted or shipped. Uber's LinkedIn
lookup never resolved (linkedin.com/company/uber redirects to an unrelated agency), an
unrated company scored as T4, and a role alerts only on the run that first sees it.

Run locally:  python3 -m pytest tests/test_late_alerts.py -q
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from radar import nightly, poll  # noqa: E402
from radar.score import score_posting  # noqa: E402

NOW = 1796000000
PROFILE = {
    "tiers": {"dream": [], "target": ["ratedco"], "watch": []},
    "clusters": {"product": {"weight": 40, "angle": "product",
                             "patterns": ["product manage"]}},
    "bonus_keywords": [], "offcycle_patterns": [],
    "scoring": {"high_fit_threshold": 60, "curated_sources": ["apmlist"],
                "gate_patterns": ["intern"], "exclude_patterns": []},
}


def _row(company, source="github:jobright-ai/test", ts=NOW - 86400, score=40):
    return {"company": company, "title": "Product Management Intern", "location": "San Francisco, CA",
            "url": f"https://example.com/{company}", "source": source, "department": "",
            "score": score, "ts": ts}


def test_fixture_profile_scores_like_the_real_one():
    # Positive control: the hand-listed company clears the bar, so a zero below means
    # "held", not "the fixture cannot score anything".
    s, brief = score_posting(_row("RatedCo"), PROFILE, {}, tier_cache={})
    assert s == 70 and brief["tier"] == "T2"


def test_unrated_company_from_a_curated_source_rides_at_t3():
    s, brief = score_posting(_row("NeverSeenCo", source="apmlist"), PROFILE, {}, tier_cache={})
    assert s == 60 and brief["tier"] == "T3"


def test_unrated_company_from_an_ordinary_source_stays_silent():
    s, brief = score_posting(_row("NeverSeenCo"), PROFILE, {}, tier_cache={})
    assert s == 40 and brief["tier"] == "unknown"


def test_rated_t4_company_is_not_rescued_by_a_curated_source():
    cache = {"smallco": {"company": "SmallCo", "band": 4, "needs_resolution": False}}
    s, brief = score_posting(_row("SmallCo", source="apmlist"), PROFILE, {}, tier_cache=cache)
    assert s == 40 and brief["tier"] == "unknown"


def test_held_role_alerts_once_its_company_is_rated():
    rows = [_row("RatedCo")]            # stored score 40: it was unrated when first seen
    got = poll.late_alert_candidates(rows, {}, PROFILE, {}, 60, NOW, tier_cache={})
    assert [(r["company"], s) for r, s, _ in got] == [("RatedCo", 70)]


def test_late_alert_skips_alerted_old_considered_and_still_unrated_rows():
    seen = {}
    alerted = _row("RatedCo")
    poll.mark_alerted(alerted, seen, NOW)
    considered = dict(_row("RatedCo"), title="Product Management Intern II", url="https://example.com/x")
    seen["late:" + poll.pid(considered)] = NOW
    old = dict(_row("RatedCo", ts=NOW - 30 * 86400), title="Product Management Intern III")
    rows = [alerted, considered, old, _row("NeverSeenCo")]
    assert poll.late_alert_candidates(rows, seen, PROFILE, {}, 60, NOW, tier_cache={}) == []


def test_resolution_priority_puts_fresh_roles_ahead_of_row_count(tmp_path, monkeypatch):
    import json
    (tmp_path / "data").mkdir()
    rows = [{"company": "ManyRows", "ts": NOW - 60 * 86400}] * 5 + [
        {"company": "OneFreshRole", "ts": NOW - 86400}, {"company": "OlderFresh", "ts": NOW - 5 * 86400}]
    (tmp_path / "data" / "queue.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    monkeypatch.setattr(nightly, "ROOT", str(tmp_path))
    assert nightly._resolution_priority(now=NOW) == ["OneFreshRole", "OlderFresh", "ManyRows"]
