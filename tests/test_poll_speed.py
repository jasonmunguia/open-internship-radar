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
