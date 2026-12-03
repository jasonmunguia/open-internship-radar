"""The poll must fit one billed Actions minute (60s).

2026-12-03: runs took 65-105s. Two causes, both invisible in review: (1) `re.search` with a
string pattern remembers only 512 patterns and the gates hold more, so one poll recompiled
the same patterns ~285,000 times; (2) Microsoft's paced 20-page walk took ~36s on its own.

Run locally:  python3 -m pytest tests/test_poll_speed.py -q
"""
import calendar
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from radar import fetchers, score, tiers  # noqa: E402


def _utc(hour, minute):
    return calendar.timegm((2026, 12, 3, hour, minute, 0))


def test_patterns_compile_once_however_many_there_are():
    patterns = [rf"\bword{i}\b" for i in range(2000)]      # far past re's 512-pattern cache
    score._rx.cache_clear()
    for _ in range(3):
        assert score._any(patterns, "has WORD1999 in it") == [r"\bword1999\b"]
    info = score._rx.cache_info()
    assert info.misses == 2000 and info.hits == 4000


def test_cached_matchers_agree_with_plain_re():
    for pat, text in ((r"\bintern\b", "Summer Intern"), (r"\bintern\b", "International"),
                      (r"product manage", "PRODUCT MANAGEMENT")):
        assert bool(score._any([pat], text)) == bool(re.search(pat, text, re.I))
    assert tiers.name_match("cia", "cia") and not tiers.name_match("cia", "financial")
    assert tiers.name_match("Scale AI", "scale ai, inc.") and not tiers.name_match("meta", "metals co")


def test_full_microsoft_walk_runs_four_times_a_day():
    full = [(h, m) for h in range(24) for m in (7, 37) if fetchers._full_sweep(_utc(h, m))]
    assert full == [(0, 7), (6, 7), (12, 7), (18, 7)]


def test_a_slow_source_is_left_behind_not_waited_for(monkeypatch):
    import time
    monkeypatch.setattr(fetchers, "fetch_greenhouse",
                        lambda name, token: (time.sleep(5) if token == "slow" else None)
                        or [{"company": name, "title": "Intern"}])
    sources = {"ats": [{"name": "Fast", "ats": "greenhouse", "token": "fast"},
                       {"name": "Slow", "ats": "greenhouse", "token": "slow"},
                       {"name": "Fast2", "ats": "greenhouse", "token": "fast"}]}
    t0 = time.time()
    postings, errors, counts = fetchers.fetch_all(sources, budget=1)
    assert time.time() - t0 < 3
    assert [p["company"] for p in postings] == ["Fast", "Fast2"]      # config order kept
    assert counts == {"Fast": 1, "Slow": -1, "Fast2": 1}   # -1: always-slow must alarm
    assert len(errors) == 1 and errors[0].startswith("Slow: still fetching")


def test_within_budget_every_source_is_counted_in_config_order(monkeypatch):
    monkeypatch.setattr(fetchers, "fetch_greenhouse", lambda name, token: [{"company": name}])
    monkeypatch.setattr(fetchers, "fetch_lever", lambda name, token: 1 / 0)
    sources = {"ats": [{"name": n, "ats": "greenhouse", "token": "t"} for n in "ABCDEFGHIJKLMNOP"]
               + [{"name": "Broken", "ats": "lever", "token": "t"}]}
    postings, errors, counts = fetchers.fetch_all(sources)
    assert [p["company"] for p in postings] == list("ABCDEFGHIJKLMNOP")
    assert counts["Broken"] == -1 and len(errors) == 1 and "division by zero" in errors[0]


def test_budget_is_longer_on_the_deep_sweep(monkeypatch):
    import time
    seen = []
    monkeypatch.setattr(fetchers, "fetch_greenhouse", lambda name, token: [])
    for sweep, want in ((False, 30), (True, 90)):
        monkeypatch.setattr(fetchers, "_full_sweep", lambda s=sweep: s)
        monkeypatch.setattr(time, "time", lambda: 1000.0)
        import threading
        orig = threading.Semaphore.acquire
        def spy(self, blocking=True, timeout=None, _o=orig):
            if timeout is not None:
                seen.append(round(timeout))
            return _o(self, blocking, timeout)
        monkeypatch.setattr(threading.Semaphore, "acquire", spy)
        fetchers.fetch_all({"ats": [{"name": "A", "ats": "greenhouse", "token": "t"}]})
        monkeypatch.setattr(threading.Semaphore, "acquire", orig)
        assert seen[-1] == want
