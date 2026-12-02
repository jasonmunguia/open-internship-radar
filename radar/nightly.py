"""Nightly deep pass — the work that needs a laptop, a model, and no hurry.

the operator keeps their machine open, so the expensive judgment-heavy jobs run at 2am rather than
competing with the 6:00am digest. Each stage is independently wrapped: a stage that fails
must not prevent the ones after it, because a partial refresh beats no refresh.

Order is deliberate. Funding first (cheap, feeds tier bands), then tier backfill (long
Scrapling run), then Claude slug resolution on whatever the deterministic path could not
resolve, then discovery, then calendar research last because it is the slowest.
"""
import json, os, sys, time
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPORT = os.path.join(ROOT, "data", "nightly.json")


def _companies_from_queue():
    """Every company the radar has actually seen — the real backfill target list. Sourced from
    the live queue rather than sources.yaml, because a board we poll is not the same thing as
    a company that has ever posted a role we care about. Ordered by how many queue rows each
    company has, most first: a big employer posts many roles, so row count puts the
    recognisable names at the front of the 150-a-night backfill and the slug-resolution
    queue instead of behind the long tail (2026-09-30 per the operator, check-in #6)."""
    names = []
    try:
        with open(os.path.join(ROOT, "data", "queue.jsonl")) as fh:
            for line in fh:
                try:
                    c = json.loads(line).get("company")
                    if c:
                        names.append(c)
                except Exception:
                    continue
    except FileNotFoundError:
        pass
    from collections import Counter
    counts = Counter(names)
    return sorted(counts, key=lambda c: -counts[c])     # stable: ties keep first-seen order



def _resolution_priority(now=None, fresh_days=28):
    """Slug-resolution order: companies with a role seen in the last `fresh_days` first,
    newest role first, then everyone else by row count as before. Row count alone put the
    long tail of many-role companies ahead of a one-role household name: Uber's single PM
    intern posting waited behind a ~440-deep queue at 25 a night and never got its turn
    (2026-12-01)."""
    now = now or time.time()
    newest = {}
    try:
        with open(os.path.join(ROOT, "data", "queue.jsonl")) as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except json.JSONDecodeError:   # a torn line must never stop the nightly
                    continue
                c, ts = r.get("company"), r.get("ts") or 0
                if c and ts >= now - fresh_days * 86400:
                    newest[c] = max(newest.get(c, 0), ts)
    except FileNotFoundError:
        pass
    fresh = sorted(newest, key=lambda c: -newest[c])
    return fresh + [c for c in _companies_from_queue() if c not in newest]


def _stage(name, fn, report):
    t0 = time.time()
    try:
        report[name] = {"ok": True, "result": fn(), "secs": round(time.time() - t0, 1)}
    except Exception as ex:
        report[name] = {"ok": False, "error": str(ex)[:200], "secs": round(time.time() - t0, 1)}
    print(f"[nightly] {name}: {json.dumps(report[name])[:220]}", flush=True)


def main():
    report = {"ts": date.today().isoformat()}

    def funding():
        from radar.funding import recent_big_form_ds
        from radar.funding_history import ingest
        # Windowed, not one wide query: EDGAR full-text search returns FEWER hits for wider
        # ranges (days=7 gave 0 while days=1 gave 1), so sweep day-by-day and union.
        total = 0
        for back in range(1, 8):
            total += ingest(recent_big_form_ds(days=back, min_amount=25_000_000))
        return {"ingested": total}

    def backfill():
        from radar.tiers import backfill as bf
        return bf(_companies_from_queue(), limit=int(os.environ.get("IR_BACKFILL_LIMIT", "150")))

    def slugs():
        import yaml
        from radar.tiers import override_band, resolve_unresolved_with_claude
        profile = yaml.safe_load(open(os.path.join(ROOT, "config", "profile.yaml")))
        # Hand-listed companies are banded by override no matter what the slug says —
        # a priority slot spent on Disney is a slot a real unknown did not get.
        return resolve_unresolved_with_claude(priority=[
            c for c in _resolution_priority() if override_band(c, profile) is None])

    def discovery():
        from radar.discover import discover
        found = discover()
        with open(os.path.join(ROOT, "data", "discovered.jsonl"), "a") as fh:
            for r in found:
                fh.write(json.dumps(r) + "\n")
        return {"found": len(found)}

    def observed():
        # Deterministic: record queue rows that ARE calendared programs opening, so the
        # calendar joint below gets ground truth, not just web estimates. Runs right
        # before calendar_research on purpose — same-night evidence reaches the prompt.
        from radar.observed import capture
        return capture()

    def calendar():
        from radar.calendar_research import run
        return run()

    def verdict_jds():
        # Deterministic JD-text capture for every tapped row (2026-08-29),
        # BEFORE feedback_patterns on purpose — same-night JDs reach that joint's
        # evidence. Plain GET -> Scrapling; runs here because Scrapling lives on the
        # local machine, not in the cloud poller.
        from radar.verdict_jd import capture
        return capture()

    def feedback():
        # Weekly pattern analysis over the 👍/👎 taps. Runs every night but gates
        # itself (min verdicts, min span, new-data-only), so most nights it reports
        # a skip with its reason — the skip string IS the quality signal.
        from radar.feedback_analysis import run
        return run()

    # NOTE: no stage for portals that require someone's third-party credentials
    # (member networks, logged-in job boards). Excluded by design, not by omission —
    # a radar must never operate someone's account for them.
    def learning():
        # Weekly learning check-in email + daily follow-up until the operator replies;
        # replies are read over IMAP and fed back into the pattern analysis.
        # Runs AFTER feedback so a fresh weekly analysis ships in the same night's
        # check-in instead of a week-stale one.
        from radar.learning_loop import run
        return run()

    for name, fn in [("funding", funding), ("tier_backfill", backfill),
                     ("slug_resolution", slugs), ("discovery", discovery),
                     ("observed_opens", observed), ("calendar_research", calendar),
                     ("verdict_jd", verdict_jds), ("feedback_patterns", feedback),
                     ("learning_loop", learning)]:
        _stage(name, fn, report)

    os.makedirs(os.path.dirname(REPORT), exist_ok=True)
    json.dump(report, open(REPORT, "w"), indent=1)

    # The nightly WRITES tracked data (discovered.jsonl, company_tiers.json, observed,
    # calendar, the report). Anything left uncommitted on the production clone is
    # destroyed by the next mirror sync — selfheal's 30-minute reset erased 10 fresh
    # discovery rows 19 seconds after they were written (2026-08-10). The writer
    # protects its own output: commit and push before exiting.
    import subprocess as _sp

    def _git(cmd):
        return _sp.run(f"git -C {ROOT} {cmd}", shell=True, capture_output=True, text=True)
    _git("add data/")
    _git('-c user.name=radar-nightly -c user.email=nightly@local commit -q -m "nightly data [skip ci]"')
    _git("pull --rebase -X ours -q")
    p = _git("push -q")
    if p.returncode != 0:
        print(f"[nightly] push failed: {p.stderr[:150]}")

    failed = [k for k, v in report.items() if isinstance(v, dict) and not v.get("ok", True)]
    print(f"[nightly] done. failed stages: {failed or 'none'}")
    return 0


if __name__ == "__main__":
    sys.path.insert(0, ROOT)
    sys.exit(main())
