"""Main poller: fetch -> diff -> score -> alert (GitHub issue) -> persist state."""
import hashlib, json, os, re, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
import yaml
from radar.fetchers import fetch_all, watch_page, watch_changed, watch_active, is_posting_live
from radar.queue_state import relay as qs_relay, req_id
from radar.score import score_posting, is_us_location
from radar.settings import MENTION, RELAY_BASE

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SEEN = os.path.join(ROOT, "data", "seen.json")
QUEUE = os.path.join(ROOT, "data", "queue.jsonl")
FUNDED = os.path.join(ROOT, "data", "funded_watch.json")
DARK_STREAK = 12   # consecutive empty/errored polls before a source counts as dark

def load_funded():
    """{company_substr_lower: {amount,date,industry}} within a rolling 120-day window."""
    if not os.path.exists(FUNDED):
        return {}
    import datetime as dt
    raw = json.load(open(FUNDED))
    # 14-day window: startups staff up right after a raise, so recency is the signal
    cutoff = (dt.date.today() - dt.timedelta(days=14)).isoformat()
    return {k: v for k, v in raw.items()
            if not k.startswith("_") and isinstance(v, dict) and str(v.get("date", "")) >= cutoff}

def refresh_funded():
    """Run the SEC Form D radar once per day; merge $60M+ raises into the watchlist."""
    import datetime as dt
    data = json.load(open(FUNDED)) if os.path.exists(FUNDED) else {}
    today = dt.date.today().isoformat()
    if data.get("_last_run") == today:
        return data
    try:
        from radar.funding import recent_big_form_ds
        rows = recent_big_form_ds(days=2, min_amount=25_000_000)
    except Exception as ex:
        rows = []
        print(f"[warn] funding refresh: {ex}", file=sys.stderr)
    # Fold the same filings into PERSISTENT funding history. Without this the funding tier
    # signal only ever knew the ~14-day rolling window, which is why MaintainX banded T4.
    # It ran every poll until 2026-10-28: 13s of SEC requests per run for data that changes
    # daily, enough on its own to push a poll past 60s and bill 2 minutes.
    try:
        from radar.funding_history import ingest as _fh_ingest
        _fh_ingest(rows)
    except Exception as ex:
        print(f"[warn] funding history ingest skipped: {ex}", file=sys.stderr)
    try:
        for r in rows:
            if r["amount"] < 60_000_000:
                continue
            key = re.sub(r"[^a-z0-9 ]", "", r["company"].lower()).strip()
            key = re.sub(r"\b(inc|llc|corp|corporation|ltd|co|technologies|labs|holdings)\b", "", key).strip()
            if len(key) >= 4:
                data[key] = {"amount": r["amount"], "date": today, "industry": r.get("industry", "?"),
                             "full_name": r["company"]}
    except Exception as ex:
        print(f"[warn] funding refresh: {ex}", file=sys.stderr)
    data["_last_run"] = today
    json.dump(data, open(FUNDED, "w"))
    return data

def pid(p):
    return hashlib.sha1(f"{p['company']}|{p['title']}|{p['url']}".lower().encode()).hexdigest()[:16]

def discovered_postings(path=None):
    """Rows found by the nightly model-first discovery joint (radar/discover.py) re-enter
    the pipeline HERE — same scoring, same family+tier gates, same seen-dedupe (pid) as
    any polled board. Discovery widens the funnel; it never bypasses the filters.

    Always logs its count when the file exists, INCLUDING zero: a dead ingest must look
    different from an empty one, or discovery can die silently the way the scraped v1 did
    (it reported success while returning nothing, twice, for different reasons)."""
    path = path or os.path.join(ROOT, "data", "discovered.jsonl")
    if not os.path.exists(path):
        return []
    out = []
    for line in open(path):
        try:
            d = json.loads(line)
        except Exception:
            continue
        if str(d.get("url", "")).startswith("http") and d.get("title"):
            out.append({"company": d.get("company", ""), "title": d.get("title", ""),
                        "location": d.get("location", ""), "url": d["url"],
                        "source": "discovery"})
    print(f"[discovery] ingested {len(out)} rows from data/discovered.jsonl")
    return out

def send_alert_email(subject, body_md):
    """Burning alert as a real email from the operator's personal Gmail — clean subject, no
    '[owner/repo]' prefix. Creds come from repo secrets. Returns True if sent."""
    pw = os.environ.get("GMAIL_APP_PASSWORD", "").replace(" ", "")
    sender = os.environ.get("GMAIL_SENDER", "")
    to = os.environ.get("ALERT_TO", "")
    if not (pw and sender and to):
        return False
    import smtplib, ssl, re as _re
    from email.message import EmailMessage
    # light markdown -> html so the email reads well
    html = _re.sub(r"^## (.+)$", r"<h2>\1</h2>", body_md, flags=_re.M)
    html = _re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", html)
    html = _re.sub(r"^(https?://\S+)$", r'<a href="\1">\1</a>', html, flags=_re.M)
    html = ("<div style=\"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,"
            "sans-serif;font-size:14px;color:#111;max-width:800px\">" +
            html.replace("\n", "<br>") + "</div>")
    m = EmailMessage()
    m["From"] = sender
    m["To"] = to
    m["Subject"] = subject
    m.set_content("This alert is HTML. Open in an HTML-capable client.")
    m.add_alternative(html, subtype="html")
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, context=ssl.create_default_context(), timeout=30) as s:
        s.login(sender, pw)
        s.send_message(m)
    return True

def create_issue(repo, token, title, body, labels):
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/issues",
        data=json.dumps({"title": title, "body": body, "labels": labels}).encode(),
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "User-Agent": "internship-radar"})
    urllib.request.urlopen(req, timeout=20)

def company_blurb(company, intel):
    cl = company.lower()
    for k, v in intel.items():
        if k in cl:
            return v
    return ""

def fit_brief_md(p, score, brief, intel=None):
    intel = intel or {}
    lines = [
        f"## {p['company']} — {p['title']}",
        f"**Fit score: {score}/100** | tier: {brief['tier']} | cluster: {brief['cluster']}"
        + (" | **off-cycle ✅**" if brief["offcycle"] else ""),
        f"**Location:** {p.get('location','?')}" + (f" | **Posted:** {p['posted_at']}" if p.get("posted_at") else ""),
        f"**Apply:** {p['url']}",
    ]
    # ✓/✗ verdict buttons on burning alerts too (2026-08-29 per the operator) — the digest had
    # them, the Apply-Now emails didn't, so alert rows never fed the tap training. Same
    # relay and job_id as the digest, so a tap here and a tap there collapse to one
    # verdict. Raw HTML anchors survive send_alert_email's md->html regexes untouched and
    # degrade to plain links in the GitHub-issue fallback. RELAY_BASE unset -> no
    # buttons, never dead links.
    if RELAY_BASE:
        y = qs_relay("", p, RELAY_BASE, action="yes")
        n = qs_relay("", p, RELAY_BASE, action="no")
        a = qs_relay(p.get("url", ""), p, RELAY_BASE, action="applied")
        lines.append(
            f"<a href='{y}' style='background:#059669;color:#fff;padding:2px 10px;"
            f"border-radius:4px;text-decoration:none'>✓ good fit</a>&nbsp;&nbsp;"
            f"<a href='{n}' style='background:#dc2626;color:#fff;padding:2px 10px;"
            f"border-radius:4px;text-decoration:none'>✗ not for me</a>&nbsp;&nbsp;"
            f"<a href='{a}' style='background:#1d4ed8;color:#fff;padding:2px 10px;"
            f"border-radius:4px;text-decoration:none'>I applied ✅</a>")
    blurb = company_blurb(p["company"], intel)
    if blurb:
        lines.append(f"**What they do:** {blurb}")
    if brief.get("funding"):
        lines.append(f"**💰 Just raised:** {brief['funding']} — staffing up, apply now.")
    lines += ["",
        # angle_pitch exists in the brief ONLY when `angles` is enabled in profile.yaml
        # (absent-means-off, no flag). The .get() guard is the correct consumer pattern:
        # render only if present. An unguarded brief['angle_pitch'] would (rightly) KeyError.
        (f"**Lead with your `{brief['angle']}` angle:** {brief['angle_pitch']}"
         if brief.get("angle_pitch") else "")]
    if brief["matched_keywords"]:
        lines.append(f"**Hooks to echo in app:** {', '.join(brief['matched_keywords'])}")
    lines += ["",
        "**Move fast:** rolling reviews reward first-72h applicants. Want warm-path contacts at this "
        "company (recruiters / your university alumni / chiefs of staff)? Reply to this and I'll pull them.",
        "", f"_source: {p['source']}_ {MENTION}"]
    return "\n".join(lines)

# ---- alert dedupe (2026-10-25) ----
# Alerts collapse cross-board copies of ONE role by company+title. That alone also
# swallowed a genuinely new requisition with the same title: Microsoft's Cambridge
# "Product Manager Intern" (posted 2026-10-23) never alerted because a different
# Microsoft "Product Manager Intern" req had alerted on 2026-08-04. A row carrying an
# ATS req id is now judged by that id; only rows without one fall back to company+title.
def alert_keys(p):
    ck = "alert:" + p.get("company", "").lower().strip() + "|" + p.get("title", "").lower().strip()
    rid = req_id(p.get("url", ""))
    return ck, ("alert:req:" + rid) if rid else None

def alert_suppressed(p, seen):
    ck, rk = alert_keys(p)
    if not rk:
        return ck in seen
    if rk in seen:
        return True
    # A req POSTED on or before the day its title already alerted is that alert's role
    # arriving from a new feed, not a new drop (Microsoft "CTJ - TS" reqs, 2026-09-11).
    prior, posted = seen.get(ck), str(p.get("posted_at") or "")[:10]
    if isinstance(prior, int) and posted:
        return posted <= time.strftime("%Y-%m-%d", time.gmtime(prior + 86400))
    return False

def mark_alerted(p, seen, now):
    ck, rk = alert_keys(p)
    seen[ck] = now
    if rk:
        seen[rk] = now

def relabel_board_rows(rows, seen, cache, hand_hosts=None):
    """Rename board rows to the employer their apply link belongs to (tiers.host_employer),
    in place; the old label is kept as `listed_as`. A row already seen under its old label
    carries that `seen` stamp to its new id, so renaming never re-ingests it as new.
    Returns how many rows were renamed."""
    from radar.tiers import host_employer
    n = 0
    for r in rows:
        emp = host_employer(r, cache, hand_hosts)
        if not emp:
            continue
        old_id = pid(r)
        r["listed_as"], r["company"] = r["company"], emp
        if old_id in seen:
            seen.setdefault(pid(r), seen[old_id])
        n += 1
    return n


LATE_ALERT_DAYS = 7      # how far back a held role can still earn its alert (older = stale news)
LATE_ALERT_CAP = 2       # per run: each costs a liveness probe + send inside the 60s budget


def late_alert_candidates(rows, seen, profile, funded, threshold, now,
                          days=LATE_ALERT_DAYS, tier_cache=None):
    """Queue rows that were BELOW the alert bar when first seen and clear it now.

    A role alerts only on the run that first sees it. So a role first seen while its
    company was unrated never alerted, even after the company was rated: Uber's 2027 PM
    intern role sat silent from 2026-11-17 on. This re-scores recent unalerted rows with
    the current rules (cache only, no network) and returns [(row, score, brief)] for the
    ones that now clear `threshold`. Each row is offered once: `late:<id>` in `seen`
    records that it was considered, so a closed posting is not re-probed every 30 minutes."""
    out = []
    for r in rows:
        if r.get("ts", 0) < now - days * 86400 or r.get("score", 0) >= threshold:
            continue
        if r.get("cluster") == "newsletter" or ("late:" + pid(r)) in seen or alert_suppressed(r, seen):
            continue
        score, brief = score_posting(r, profile, funded, tier_cache=tier_cache)
        if score is not None and score >= threshold:
            out.append((r, score, brief))
    return out


def seed_req_alert_keys(seen, rows, window=2 * 86400):
    """Backfill req keys for roles alerted before req keys existed: a queue row whose
    company+title alerted within `window` of the row's own ingest IS that alert's role
    (its direct-ATS copy). A row first seen long after the alert is a different req and
    is left alone — that is exactly the case the req key exists to let through."""
    for r in rows:
        ck, rk = alert_keys(r)
        if rk and rk not in seen and isinstance(seen.get(ck), int) and abs(r.get("ts", 0) - seen[ck]) <= window:
            seen[rk] = seen[ck]

def prune_seen(seen, now, retain=90 * 86400, alert_retain=365 * 86400):
    """Posting keys expire at 90 days, alert keys at a year, page-watch hashes never.
    cfwatch: is the Mac scrape's deadline-page hash; it was being pruned every poll (a
    string, not a timestamp), so that watcher never had a previous hash to compare."""
    return {k: v for k, v in seen.items()
            if k.startswith(("page:", "cfwatch:"))
            or (isinstance(v, int) and v >= now - (alert_retain if k.startswith("alert:") else retain))}

def main():
    with open(os.path.join(ROOT, "config", "profile.yaml")) as f:
        profile = yaml.safe_load(f)
    with open(os.path.join(ROOT, "config", "sources.yaml")) as f:
        sources = yaml.safe_load(f)
    intel_path = os.path.join(ROOT, "config", "company_intel.yaml")
    intel = yaml.safe_load(open(intel_path)) if os.path.exists(intel_path) else {}
    t0 = time.time()
    seen = json.load(open(SEEN)) if os.path.exists(SEEN) else {}
    first_run = not seen

    if os.path.exists(QUEUE):
        _rows = []
        with open(QUEUE) as fh:
            for line in fh:
                try:
                    _rows.append(json.loads(line))
                except json.JSONDecodeError:
                    pass   # a torn line must never stop the poll
        seed_req_alert_keys(seen, _rows)

    # The page watchers start FIRST and run underneath the source fetch. Run after it, they
    # added 30s to every poll: a page that hangs or refuses (NGA, DIA, State) sat through
    # three 20s tries while nothing else was happening (measured 2026-12-03, `watch 30`).
    def _watch(w):
        try:
            return watch_page(w["name"], w["url"]), None
        except Exception as ex:
            return None, ex
    _today = time.strftime("%Y-%m-%d", time.gmtime())
    _pages = [w for w in sources.get("watch_pages", []) if watch_active(w, _today)]
    _watch_pool = ThreadPoolExecutor(8)
    _watch_futures = [_watch_pool.submit(_watch, w) for w in _pages]

    postings, errors, counts = fetch_all(sources)
    fetch_secs = time.time() - t0
    # Where the rest of the run went, printed with the totals: a slow stage that is not
    # named cannot be fixed (2026-12-03: 33s hid after the fetch and no log line said where).
    stages, _mark = {}, [time.time()]

    def _stage(name):
        stages[name] = stages.get(name, 0) + time.time() - _mark[0]
        _mark[0] = time.time()
    for e in errors:
        print(f"[warn] {e}", file=sys.stderr)
    postings += discovered_postings()

    from radar.tiers import load_cache as _load_tier_cache
    _tier_cache = _load_tier_cache()
    _hand_hosts = profile["scoring"].get("careers_hosts") or {}
    print(f"[relabel] {relabel_board_rows(postings, seen, _tier_cache, _hand_hosts)} board "
          f"postings renamed to the employer their apply link belongs to")

    _stage("ingest")
    refresh_funded()          # SEC Form D $60M+ radar, once/day
    funded = load_funded()    # rolling 120-day watchlist -> scorer promotes these companies

    gh_repo = os.environ.get("GITHUB_REPOSITORY", "")
    gh_token = os.environ.get("GITHUB_TOKEN", "")
    threshold = profile["scoring"]["high_fit_threshold"]
    new_count = alert_count = 0
    _stage("funded")

    with open(QUEUE, "a") as q:
        for p in postings:
            k = pid(p)
            if k in seen:
                continue
            seen[k] = int(time.time())
            score, brief = score_posting(p, profile, funded)
            if score is None:
                continue
            new_count += 1
            rec = {**p, "score": score, **brief, "ts": int(time.time())}
            q.write(json.dumps(rec) + "\n")
            # burning alert on high fit. Prestige giants are dream-tier (+40), so their business/ops/
            # product roles clear the bar and burn fast, while off-fit SWE/design roles stay below it (no spam).
            # first run seeds state silently — don't flood 500 issues
            # cross-source dedup: the same role often lists on a company board AND a VC portfolio board;
            # alert on it once (by company+title), not once per board.
            if not first_run and score >= threshold and gh_token and not alert_suppressed(p, seen):
                # Liveness gate (career-ops doctrine): only alert on a posting that's still open.
                # Cheap because it runs ONLY on the handful that clear the alert threshold.
                if not is_posting_live(p.get("url", "")):
                    print(f"[skip] dead posting: {p['company']} — {p['title']}")
                    continue
                subj = f"📜Apply Now — {p['company']}: {p['title']} [{score}]"
                body = fit_brief_md(p, score, brief, intel)
                try:
                    if not send_alert_email(subj, body):      # clean-subject email preferred
                        create_issue(gh_repo, gh_token, subj, body, ["alert", brief["tier"]])
                    mark_alerted(p, seen, int(time.time()))
                    alert_count += 1
                    time.sleep(1)
                except Exception as ex:
                    print(f"[warn] alert failed ({p['company']}): {ex}", file=sys.stderr)
                    try:                                       # last resort: GitHub issue
                        create_issue(gh_repo, gh_token, subj, body, ["alert", brief["tier"]])
                        mark_alerted(p, seen, int(time.time()))
                        alert_count += 1
                    except Exception as ex2:
                        print(f"[warn] issue fallback failed: {ex2}", file=sys.stderr)

    _stage("score+alert")
    # ---- late alerts: roles held while their company was unrated (see late_alert_candidates) ----
    if not first_run and gh_token and os.path.exists(QUEUE):
        _late_rows = []
        with open(QUEUE) as fh:
            for line in fh:
                try:
                    _late_rows.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
        # Rows queued under an acquired startup's name before the rename existed.
        relabel_board_rows(_late_rows, seen, _tier_cache, _hand_hosts)
        # One cache load for the whole pass: without it every row re-read the tier file and
        # the pass cost ~50s of the run's 60s budget (run 46795650410, 2026-12-02).
        _late = late_alert_candidates(_late_rows, seen, profile, funded, threshold, int(time.time()),
                                      tier_cache=_tier_cache)
        print(f"[late-alert] {len(_late)} held roles now clear the bar (sending up to {LATE_ALERT_CAP})")
        for p, score, brief in _late[:LATE_ALERT_CAP]:
            seen["late:" + pid(p)] = int(time.time())
            if alert_suppressed(p, seen):      # an earlier copy in this same batch alerted
                continue
            if not is_posting_live(p.get("url", "")):
                print(f"[skip] dead posting (late): {p['company']} — {p['title']}")
                continue
            subj = f"📜Apply Now — {p['company']}: {p['title']} [{score}]"
            body = (f"_First seen {time.strftime('%b %d', time.gmtime(p.get('ts', 0)))}; held until "
                    f"the company was rated._\n\n" + fit_brief_md(p, score, brief, intel))
            try:
                if not send_alert_email(subj, body):
                    create_issue(gh_repo, gh_token, subj, body, ["alert", brief["tier"]])
                mark_alerted(p, seen, int(time.time()))
                alert_count += 1
                time.sleep(1)
            except Exception as ex:
                print(f"[warn] late alert failed ({p['company']}): {ex}", file=sys.stderr)

    # Newsletters moved to radar/local_scrape.py (2026-10-28): Substack answers GitHub's
    # runners with 403 on every run, so they never loaded here. They feed the digest only.

    _stage("late")
    # fellowship page watchers: content change -> instant issue
    # Fetched concurrently (12s serial was a fifth of the 30-min poll's run time);
    # each page's result, or its exception, is handled in config order as before.
    # (started before the source fetch, see _watch_pool above; collected here)
    _hashes = [f.result() for f in _watch_futures]
    _watch_pool.shutdown()
    for w, (h, err) in zip(_pages, _hashes):
        try:
            if err is not None:
                raise err
            key = f"page:{w['url']}"
            old = seen.get(key)
            seen[key] = h
            if watch_changed(old, h) and gh_token:
                create_issue(gh_repo, gh_token,
                             f"[watch] {w['name']} page changed — possible cohort/app opening",
                             f"{w['url']} content changed since last check. If applications opened, "
                             f"apply day-one and start referral outreach. {MENTION}", ["watch"])
        except Exception as ex:
            print(f"[warn] watch {w['name']}: {ex}", file=sys.stderr)

    _stage("watch")
    # ---- health monitoring: catch sources that silently went dark (ATS migration, dead token) ----
    HEALTH = os.path.join(ROOT, "data", "health.json")
    health = json.load(open(HEALTH)) if os.path.exists(HEALTH) else {}
    for name, n in counts.items():
        h = health.get(name, {"streak": 0, "ever_good": False, "alerted": False})
        if n > 0:
            h = {"streak": 0, "ever_good": True, "alerted": False}
        elif h.get("ever_good"):   # was healthy, now 0 or errored
            h["streak"] = h.get("streak", 0) + 1
            # 12 consecutive dark runs (~6h at the 30-min cadence) on a previously-good
            # source -> alert once. Was 3 at the 2h cadence; 3 now would be 90 minutes.
            if h["streak"] >= DARK_STREAK and not h.get("alerted") and gh_token:
                try:
                    create_issue(gh_repo, gh_token,
                                 f"⚠️ [health] source '{name}' went dark ({'errors' if n < 0 else '0 results'} x{h['streak']})",
                                 f"`{name}` returned {'errors' if n < 0 else 'zero postings'} for {h['streak']} "
                                 f"consecutive polls but was healthy before. Likely an ATS migration or dead token — "
                                 f"needs a token re-check in config/sources.yaml. {MENTION}", ["health"])
                    h["alerted"] = True
                except Exception as ex:
                    print(f"[warn] health issue failed: {ex}", file=sys.stderr)
        health[name] = h
    json.dump(health, open(HEALTH, "w"))

    _stage("health")
    # ---- self-heal: strip any non-US rows that predate (or slipped past) the location gate ----
    # Rows scored before a gate existed stay in the queue forever otherwise. Re-checking every
    # run means a rule change retroactively cleans history with no manual purge.
    if os.path.exists(QUEUE):
        from radar.score import _any
        _gates = profile["scoring"]["gate_patterns"]
        _excl = profile["scoring"].get("exclude_patterns", [])
        _relic_log = os.path.join(ROOT, "data", "dropped_relics.jsonl")
        kept_rows, dropped_foreign, dropped_relic, renamed = [], 0, 0, 0
        for line in open(QUEUE):
            try:
                row = json.loads(line)
            except Exception:
                continue
            renamed += relabel_board_rows([row], seen, _tier_cache, _hand_hosts)
            if row.get("cluster") != "newsletter" and not is_us_location(
                    row.get("location", ""), row.get("department", "")):
                dropped_foreign += 1
                continue
            # Gate-relic purge (2026-08-15): rows scored under OLD gate patterns stay
            # queued forever otherwise — bare 'intern' matched inside 'International'
            # until the 08-14 word-boundary fix, and a full-time "Product Manager |
            # International" topped the email a day AFTER the gate was fixed. Re-check
            # against CURRENT patterns. Caveat: scoring saw the description, the queue
            # row doesn't carry it — so a row gated in via description alone would be
            # dropped here. Every drop is therefore LOGGED to dropped_relics.jsonl
            # (never silent), same posture as dropped_unmatched.jsonl.
            if row.get("cluster") != "newsletter":
                _rowtext = " ".join(str(row.get(k, "")) for k in ("title", "department", "location"))
                if not _any(_gates, _rowtext) or _any(_excl, row.get("title", "")):
                    dropped_relic += 1
                    with open(_relic_log, "a") as rl:
                        rl.write(json.dumps(row) + "\n")
                    continue
            kept_rows.append(json.dumps(row) + "\n")
        if dropped_foreign or dropped_relic or renamed:
            with open(QUEUE, "w") as q:
                q.writelines(kept_rows)
            print(f"[self-heal] removed {dropped_foreign} non-US rows, "
                  f"{dropped_relic} gate-relic rows (logged to dropped_relics.jsonl); "
                  f"renamed {renamed} queued board rows to their real employer")

    _stage("heal")
    # ---- pruning: keep seen/queue bounded to a 90-day window so the repo never bloats over years ----
    # Alert keys outlive posting keys: GitHub lists keep a role for months, so when its
    # 90-day posting key expired the role read as new and its alert key — pruned on the
    # same clock — no longer suppressed it. The first alerts (2026-07-30) hit that edge
    # on 2026-10-28. An alert fires once per role; a year covers any recruiting cycle.
    RETAIN = 90 * 86400
    cutoff = int(time.time()) - RETAIN
    before = len(seen)
    seen = prune_seen(seen, int(time.time()))
    if os.path.exists(QUEUE):
        kept = []
        for line in open(QUEUE):
            try:
                if json.loads(line).get("ts", 0) >= cutoff:
                    kept.append(line if line.endswith("\n") else line + "\n")
            except Exception:
                continue
        with open(QUEUE, "w") as q:
            q.writelines(kept)
    json.dump(seen, open(SEEN, "w"))

    _stage("prune")
    # ---- heartbeat: proof-of-life for the dead-man's switch (a separate watcher reads this) ----
    dark = sorted(k for k, v in health.items() if v.get("streak", 0) >= DARK_STREAK)
    json.dump({"last_poll": int(time.time()), "postings": len(postings),
               "new_scored": new_count, "alerts": alert_count,
               "dark_sources": dark, "seen_pruned_from": before, "seen_now": len(seen)},
              open(os.path.join(ROOT, "data", "heartbeat.json"), "w"))

    print(f"postings={len(postings)} new_scored={new_count} alerts={alert_count} "
          f"dark={len(dark)} seen={before}->{len(seen)} first_run={first_run} "
          f"secs={time.time() - t0:.0f} (fetch {fetch_secs:.0f}; "
          + " ".join(f"{k} {v:.0f}" for k, v in stages.items()) + ")")   # job must stay <60s: 1 billed minute

if __name__ == "__main__":
    main()
