"""Source fetchers: ATS boards (Greenhouse/Lever/Ashby) + GitHub job-list repos."""
import re, json, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

from radar.settings import USER_AGENT

UA = {"User-Agent": USER_AGENT}

# ---- pay extraction (2026-08-15: show salary/hourly pay in the digest) ----
# Deterministic only — no model call, no extra HTTP. Reads pay from what the ATS list
# response already carries: Lever's salaryRange/descriptionPlain, Ashby's
# compensationTierSummary, speedrun's comp_min/max. Greenhouse/Workday list endpoints
# carry no pay, so those rows have none — blank means "board didn't publish it",
# never "extraction silently died" (test_feedback.py holds a positive control).
_PAY_HOURLY = re.compile(
    r"(\$\d{1,3}(?:\.\d{2})?(?:\s*(?:[-–—~]|to)\s*\$?\d{1,3}(?:\.\d{2})?)?)\s*(?:/\s*|\bper\s+)(?:hr|hour)",
    re.I)
_PAY_ANNUAL = re.compile(
    r"(\$\d{2,3},\d{3}(?:\s*(?:[-–—~]|to)\s*\$?\d{2,3},\d{3})?)")
_PAY_K = re.compile(
    r"(\$\d{2,3}\s?[kK](?:\s*(?:[-–—~]|to)\s*\$?\d{2,3}\s?[kK])?)")

def extract_pay(text):
    """Best-effort pay string from posting text: '$45–$55/hr' or '$120,000–$140,000/yr'.
    Hourly checked first — intern comp is usually hourly and an hourly figure next to an
    annualized range is the one an intern actually gets paid."""
    if not text:
        return ""
    m = _PAY_HOURLY.search(text)
    if m:
        return re.sub(r"\s+", "", m.group(1)) + "/hr"
    m = _PAY_ANNUAL.search(text) or _PAY_K.search(text)
    if m:
        return re.sub(r"\s+", "", m.group(1)) + "/yr"
    return ""


def _get(url, timeout=20, retries=3):
    """GET with backoff. Job boards rate-limit and time out routinely; without retries a single
    blip starts a false 'source went dark' streak (this is exactly what happened to Anduril on
    2026-07-30 — its board was serving 2,142 jobs minutes after the alert fired)."""
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            # 4xx other than 429 is a real answer ("this board is gone") — don't waste retries.
            if e.code != 429 and 400 <= e.code < 500:
                raise
            last = e
        except Exception as e:
            last = e
        if attempt < retries - 1:
            time.sleep(1.5 * (2 ** attempt))          # 1.5s, 3s
    raise last

def _post(url, body, timeout=20):
    req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={**UA, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")

def fetch_greenhouse(company, token):
    jobs = json.loads(_get(f"https://boards-api.greenhouse.io/v1/boards/{token}/jobs"))["jobs"]
    return [{"company": company, "title": j["title"], "location": (j.get("location") or {}).get("name", ""),
             "url": j["absolute_url"], "department": " ".join(d.get("name","") for d in j.get("departments",[]) if d),
             "posted_at": (j.get("first_published") or j.get("updated_at") or "")[:10],
             "source": f"greenhouse:{token}"} for j in jobs]

def fetch_lever(company, org):
    jobs = json.loads(_get(f"https://api.lever.co/v0/postings/{org}?mode=json"))
    out = []
    for j in jobs:
        ts = j.get("createdAt")
        posted = ""
        if ts:
            import datetime as _dt
            posted = _dt.datetime.utcfromtimestamp(ts / 1000).strftime("%Y-%m-%d")
        # Structured salaryRange first (pay-transparency postings carry it); regex over
        # the plain description otherwise.
        sr = j.get("salaryRange") or {}
        if sr.get("min") and sr.get("max"):
            unit = "/hr" if "hour" in str(sr.get("interval", "")).lower() else "/yr"
            pay = f"${int(sr['min']):,}–${int(sr['max']):,}{unit}"
        else:
            pay = extract_pay(f"{j.get('descriptionPlain','')} {j.get('additionalPlain','')}")
        out.append({"company": company, "title": j["text"], "location": (j.get("categories") or {}).get("location", ""),
                    "url": j["hostedUrl"], "department": (j.get("categories") or {}).get("team", ""),
                    "posted_at": posted, "pay": pay, "source": f"lever:{org}"})
    return out

def fetch_workday(company, token, search="intern", facets=None):
    """token = 'tenant/site'. Workday cxs JSON API. A source may set its own `search`
    words and `facets` filter (sources.yaml): Accenture calls its interns "Summer
    Analyst" and posts worldwide, so "intern" finds 2,000 mostly non-US rows while
    US + "summer" is 11 rows in one request (2026-10-28)."""
    tenant, _, site = token.partition("/")
    # infer wd host number from a known map or default wd1; caller can pass 'tenant@wd5/site'
    host = "wd1"
    if "@" in tenant:
        tenant, host = tenant.split("@")
    url = f"https://{tenant}.{host}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs"
    base = f"https://{tenant}.{host}.myworkdayjobs.com/en-US/{site}"
    out = []
    # Paginate to the reported total (cap 600). The old fixed 100-row window was full for
    # Nvidia (exactly 100 "intern" hits, relevance-sorted), so anything past it never arrived.
    total = 100
    offset = 0
    body = {"appliedFacets": dict(facets or {}), "limit": 20, "offset": 0, "searchText": search}
    by_facet = bool(facets)     # a configured filter is exact: page through it, no intern heuristics
    hdrs = {"User-Agent": UA["User-Agent"], "Content-Type": "application/json", "Accept": "application/json"}
    opener = None
    while offset < min(total, 600):
        body["offset"] = offset
        try:
            raw = _post_hdr(url, body, hdrs, opener=opener) if opener else _post_hdr(url, body, hdrs)
        except urllib.error.HTTPError as e:
            # Cloudflare fronts some tenants (Home Depot, Intel; 2026-12-03) and 429s any POST
            # lacking its __cf_bm cookie (`cf-mitigated: challenge`). The board-page GET sets
            # that cookie even when it itself 429s: prime a jar once, then POST through it.
            if e.code != 429 or opener:
                raise
            import http.cookiejar
            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
            try:
                opener.open(urllib.request.Request(base, headers={"User-Agent": UA["User-Agent"]}), timeout=20).read()
            except OSError:     # expected: the priming GET itself 429s; only its Set-Cookie matters
                pass
            raw = _post_hdr(url, body, hdrs, opener=opener)
        data = json.loads(raw)
        jp = data.get("jobPostings", [])
        if not jp:
            break
        has_intern = any(re.search(r"\bintern", j.get("title", ""), re.I) for j in jp)
        # Some tenants ignore searchText and sort by date (Micron, 2026-10-27: page one was
        # all engineers, so the early break below returned zero interns while 9 had posted
        # that day). Their intern facet is exact, so restart filtered by it, unbroken.
        if offset == 0 and not has_intern and not by_facet:
            facet = _workday_intern_facet(data)
            if facet:
                body = {"appliedFacets": facet, "limit": 20, "offset": 0, "searchText": ""}
                by_facet = True
                continue
        for j in jp:
            out.append({"company": company, "title": j.get("title", ""),
                        "location": j.get("locationsText", ""),
                        "url": base + j.get("externalPath", ""),
                        "department": "", "posted_at": "", "source": f"workday:{tenant}"})
        if offset == 0:
            total = int(data.get("total") or 100)
        # Results are relevance-sorted and "intern" also matches "International": once a
        # whole page carries no intern title, the real hits are exhausted.
        if len(jp) < 20 or (not by_facet and not has_intern):
            break
        offset += 20
    return out

def _workday_intern_facet(data):
    """{facetParameter: [ids]} for the tenant's intern job-type/category facet, else None."""
    for f in data.get("facets", []):
        if f.get("facetParameter") not in ("workerSubType", "jobFamilyGroup"):
            continue
        ids = [v["id"] for v in f.get("values", [])
               if v.get("id") and re.search(r"\bintern", v.get("descriptor", ""), re.I)]
        if ids:
            return {f["facetParameter"]: ids}
    return None

def fetch_smartrecruiters(company, org):
    out = []
    for offset in (0, 100, 200):
        data = json.loads(_get(f"https://api.smartrecruiters.com/v1/companies/{org}/postings?limit=100&offset={offset}"))
        content = data.get("content", [])
        if not content:
            break
        for j in content:
            loc = j.get("location", {}) or {}
            out.append({"company": company, "title": j.get("name", ""),
                        "location": ", ".join(x for x in (loc.get("city"), loc.get("region"), loc.get("country")) if x),
                        "url": f"https://jobs.smartrecruiters.com/{org}/{j.get('id','')}",
                        "department": (j.get("department") or {}).get("label", ""),
                        "posted_at": str(j.get("releasedDate") or "")[:10], "source": f"smartrecruiters:{org}"})
        if len(content) < 100:
            break
    return out

def fetch_eightfold(company, token):
    """token = 'host|domain', e.g. 'explore.jobs.netflix.net|netflix.com'."""
    host, _, domain = token.partition("|")
    out = []
    for start in (0, 10, 20, 30):
        data = json.loads(_get(f"https://{host}/api/apply/v2/jobs?domain={domain}&query=intern&start={start}&num=10"))
        positions = data.get("positions", []) or data.get("jobs", [])
        if not positions:
            break
        for j in positions:
            out.append({"company": company, "title": j.get("name", "") or j.get("title", ""),
                        "location": j.get("location", "") or ", ".join(j.get("locations", []) or []),
                        "url": j.get("canonicalPositionUrl") or j.get("apply_url") or j.get("url", ""),
                        "department": "", "posted_at": "", "source": f"eightfold:{domain}"})
        if len(positions) < 10:
            break
    return out

def fetch_oraclecloud(company, token):
    """token = 'tenant|siteNumber', e.g. 'jpmc|CX_1001'. Oracle Cloud Recruiting's public
    CE API — keyless JSON, used by the finance/CPG giants the aggregator boards never
    carry (verified 2026-08-22: jpmc returned '2027 Markets Summer Analyst Program')."""
    tenant, _, site = token.partition("|")
    # `expand` is REQUIRED: without it the API returns 200 with an empty requisitionList
    # — a classic wrong-200 (verified 2026-08-22: same query, 0 rows bare vs 99 expanded).
    data = json.loads(_get(
        f"https://{tenant}.fa.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions"
        f"?onlyData=true&expand=requisitionList.secondaryLocations"
        f"&finder=findReqs;siteNumber={site},keyword=intern,limit=100"))
    out = []
    for j in (data.get("items") or [{}])[0].get("requisitionList", []):
        rid = j.get("Id", "")
        out.append({"company": company, "title": j.get("Title", ""),
                    "location": j.get("PrimaryLocation", ""),
                    "url": f"https://{tenant}.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/{site}/job/{rid}",
                    "department": "", "posted_at": str(j.get("PostedDate", "")),
                    "source": f"oraclecloud:{tenant}"})
    return out

def fetch_ashby(company, org):
    data = json.loads(_get(f"https://api.ashbyhq.com/posting-api/job-board/{org}"), strict=False)
    return [{"company": company, "title": j["title"], "location": j.get("location", ""),
             "url": j.get("jobUrl") or j.get("applyUrl", ""), "department": j.get("department", "") or j.get("team", ""),
             "posted_at": str(j.get("publishedAt") or j.get("publishedDate") or "")[:10],
             # Ashby publishes a ready-made comp string when the employer opts in.
             "pay": j.get("compensationTierSummary") or "",
             "source": f"ashby:{org}"} for j in data.get("jobs", [])]

def fetch_substack(name, sub):
    """New posts from a Substack RSS feed -> newsletter items."""
    xml = _get(f"https://{sub}.substack.com/feed")
    items = re.findall(r"<item>(.*?)</item>", xml, re.S)
    out = []
    for it in items[:10]:
        t = re.search(r"<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</title>", it, re.S)
        l = re.search(r"<link>(.*?)</link>", it, re.S)
        d = re.search(r"<pubDate>(.*?)</pubDate>", it, re.S)
        if t and l:
            out.append({"company": name, "title": t.group(1).strip(), "location": "",
                        "url": l.group(1).strip(), "department": "",
                        "posted_at": (d.group(1).strip() if d else ""), "type": "newsletter",
                        "source": f"substack:{sub}"})
    return out

# Version tag on every watch hash. Bump it whenever watch_text() changes what it
# hashes: watch_changed() treats a hash from another version as "no baseline", so the
# change of method re-baselines every page silently instead of alerting on all of them.
WATCH_V = "m1:"

def watch_text(html):
    """The text a watch hash covers: the page's <main> block when it has one.

    Site chrome is not program content. nasa.gov's mega-menu carries a rotating news
    feed with relative dates ("3 days ago"), and CDN nodes serve different copies of
    it, so hashing the whole page flipped on nearly every poll (30-48 false [watch]
    alerts a day per NASA page, 2026-11-11 to 11-15) while <main> never changed.
    """
    m = re.search(r"<main\b.*?</main>", html, flags=re.DOTALL)
    text = re.sub(r"<script.*?</script>|<style.*?</style>|<[^>]+>", " ",
                  m.group(0) if m else html, flags=re.DOTALL)
    return re.sub(r"\s+", " ", text).strip()

def watch_page(name, url):
    """Hash a program page; caller diffs the hash to detect cohort openings."""
    import hashlib
    # One 12s try, not three 20s ones: a page that is down now is read again in 30 minutes,
    # and waiting on it is what pushed the poll past its billed minute.
    return WATCH_V + hashlib.sha1(watch_text(_get(url, timeout=12, retries=1)).encode()).hexdigest()

def watch_changed(old, new):
    """True only when both hashes are the current version and differ."""
    return bool(old) and old.startswith(WATCH_V) and old != new

def watch_active(w, today):
    """False while a watch page's optional `active_from` is after `today` (both YYYY-MM-DD).

    Lets a page sit dormant between application cycles and switch itself back on
    (NASA Pathways: closed 2026-09-25, summer dates post in early 2027).
    """
    start = w.get("active_from")
    return not start or str(start)[:10] <= today

def _post_hdr(url, body, headers, timeout=20, opener=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    with (opener.open if opener else urllib.request.urlopen)(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")

def _pick(d, *keys, default=""):
    for k in keys:
        v = d.get(k)
        if v:
            return v
    return default

def fetch_getro(company, collection_id):
    # exact Accept header required or Getro 406s; hitsPerPage caps at 20, so paginate
    out = []
    for page in range(6):
        raw = _post_hdr(f"https://api.getro.com/api/v2/collections/{collection_id}/search/jobs",
                        {"hitsPerPage": 20, "page": page, "query": "intern", "filters": {}},
                        {"User-Agent": UA["User-Agent"], "Content-Type": "application/json",
                         "Accept": "application/json"})
        data = json.loads(raw)
        jobs = data.get("results", {}).get("jobs") if isinstance(data.get("results"), dict) else None
        jobs = jobs or data.get("jobs", []) or (data.get("results") if isinstance(data.get("results"), list) else [])
        if not jobs:
            break
        for j in jobs:
            org = j.get("organization") or {}
            out.append({"company": f"{_pick(org, 'name', default=company)}",
                        "title": _pick(j, "title", "name"),
                        "location": ", ".join(j.get("locations", [])) if isinstance(j.get("locations"), list) else str(j.get("locations", "")),
                        "url": _pick(j, "url", "applyUrl", "hostedUrl"),
                        "department": "", "source": f"getro:{collection_id}"})
        if len(jobs) < 20:
            break
    return out

def _consider_session(host):
    """Consider gates /api-boards/* behind a session cookie + matching csrfToken; a bare POST
    gets 412. Both come from one GET of the board root: cookie via the jar, token from the
    inlined page state. Returns (opener, token) — reuse the opener so the cookie rides along."""
    import http.cookiejar
    opener = urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    req = urllib.request.Request(f"https://{host}/", headers=UA)
    with opener.open(req, timeout=12) as r:
        page = r.read().decode("utf-8", "replace")
    m = re.search(r"""csrfToken["']?\s*[:=]\s*["']([^"']{6,120})""", page)
    if not m:
        raise ValueError(f"consider: no csrfToken on https://{host}/ (board moved off Consider?)")
    return opener, m.group(1)

def fetch_consider(company, token):
    """Consider-platform board. token = 'host|board_id' (host omitted -> jobs.{slug}.com).

    host is pure TRANSPORT and board_id selects the tenant — the API is multi-tenant, so a
    board whose own domain has left Consider is still reachable via any live Consider host.

    Asks for the board's own Intern seniority, not the text "intern" (2026-12-03): text
    search matches thousands of jobs in no useful order (NEA: 5,797, interns scattered
    through it), so the old first-100 read got ~24 internships across seven boards where
    the seniority filter returns 401 and drops none the text search found. Paged through
    meta.sequence in case a board ever holds more than one page."""
    host, _, board_id = token.partition("|")
    if not board_id:
        board_id = host
    try:
        return _consider_interns(company, host, board_id)
    except (TimeoutError, urllib.error.URLError) as e:
        # A read stall raises TimeoutError; a connect/TLS stall arrives wrapped in URLError.
        if not isinstance(getattr(e, "reason", e), TimeoutError) and "timed out" not in str(e):
            raise
        # The hosts stall now and then (one board in a few runs, 2026-12); one quick retry
        # fits inside the poll's fetch budget where a single 30s wait used to eat all of it.
        return _consider_interns(company, host, board_id)


def _consider_interns(company, host, board_id, page_size=500, max_pages=4):
    opener, csrf = _consider_session(host)
    jobs, sequence = [], None
    for _ in range(max_pages):
        meta = {"size": page_size}
        if sequence:
            meta["sequence"] = sequence
        req = urllib.request.Request(
            f"https://{host}/api-boards/search-jobs",
            data=json.dumps({"meta": meta,
                             "board": {"id": board_id, "isParent": True},
                             "query": {"promoteFeatured": True, "jobSeniority": ["intern"]}}).encode(),
            headers={"User-Agent": UA["User-Agent"], "Content-Type": "application/json",
                     "Accept": "application/json", "x-csrf-token": csrf,
                     "Origin": f"https://{host}", "Referer": f"https://{host}/"})
        with opener.open(req, timeout=12) as r:
            # A host that has migrated off Consider serves its SPA catch-all here: HTTP 200 with
            # an HTML body, which json.loads reports as 'Expecting value: line 1 column 1'. Name
            # the real fault instead — a wrong 200 must never look like a parse bug.
            if "json" not in r.headers.get("Content-Type", ""):
                raise ValueError(f"consider: {host} returned HTML, not JSON — host is no longer a "
                                 f"Consider board (use another Consider host as transport)")
            data = json.loads(r.read().decode("utf-8", "replace"))
        page = data.get("jobs", [])
        jobs.extend(page)
        sequence = (data.get("meta") or {}).get("sequence")
        if not page or not sequence or len(jobs) >= data.get("total", 0):
            break
    return [{"company": _pick(j, "companyName", "company", default=company),
             "title": _pick(j, "title", "name"),
             "location": str(_pick(j, "locations", "location")),
             "url": _pick(j, "applyUrl", "url", "jobUrl"),
             "posted_at": str(_pick(j, "createdAt", "publishedAt", "timeStamp"))[:10],
             "department": "", "source": f"consider:{board_id}"} for j in jobs]

def fetch_a16z(company="a16z portfolio", token="jobs.a16z.com|andreessen-horowitz"):
    return fetch_consider(company, token)

def fetch_speedrun(company="a16z speedrun network", pages=12):
    """a16z speedrun talent network — public v1 API (no auth/keys).
    Covers the a16z portfolio (10k+ roles) AND a wider 'market' set, ~4.7k tagged seniority=intern.
    Documented at /developers; spec at /api/v1/openapi.json. Sorted recent-first, so a dozen pages
    comfortably covers everything new since the last 30-minute run. Carries real publish dates and
    comp bands, which most ATS feeds don't.
    Pages 2+ are fetched concurrently (2026-10-28): the API's per-page latency swings from 0.1s
    to ~6s, so twelve serial pages took 4s on a good minute and 70s on a bad one. That was the
    whole poll's critical path, and the difference between a run billing 1 Actions minute or 2."""
    def get_page(page):
        try:
            return json.loads(_get("https://speedrun-talent-network.com/api/v1/jobs"
                                   f"?sen=intern&sort=recent&page={page}"))
        except Exception:
            return None

    first = get_page(1)
    last = min(pages, (first or {}).get("total_pages") or 1)
    with ThreadPoolExecutor(6) as ex:
        rest = list(ex.map(get_page, range(2, last + 1)))
    out = []
    for data in [first] + rest:
        jobs = (data or {}).get("jobs", [])
        if not jobs:
            break      # a failed or empty page ends the walk, as the serial loop did
        for j in jobs:
            comp = ""
            if j.get("comp_min"):
                comp = f"${int(j['comp_min'])//1000}k-{int(j.get('comp_max') or 0)//1000}k"
            out.append({"company": _pick(j, "company", "company_slug", default=company),
                        "title": _pick(j, "title"),
                        "location": str(_pick(j, "location")),
                        "url": _pick(j, "url", "company_url"),
                        # comp moved out of department (2026-08-15): it now has a first-class
                        # field; keeping it in department polluted keyword matching.
                        "department": _pick(j, "function"),
                        "pay": (comp + "/yr") if comp else "",
                        "posted_at": str(_pick(j, "published_at"))[:10],
                        "source": "speedrun"})
    return out

def fetch_amazon(company="Amazon"):
    """US-only, multi-query, paginated.
    country=USA is essential: without it the 100-result window fills with Mexico/Brazil/India
    postings and US roles never surface. 'internship' returns ~1500 US hits vs ~35 for 'intern'."""
    import urllib.parse, time as _t
    out, seen = [], set()
    for query, pages in (("internship", 3), ("intern", 1), ("university", 1)):
        for page in range(pages):
            url = ("https://www.amazon.jobs/en/search.json"
                   f"?base_query={urllib.parse.quote(query)}&country=USA"
                   f"&offset={page * 100}&result_limit=100")
            try:
                jobs = json.loads(_get(url)).get("jobs", [])
            except Exception:
                break
            if not jobs:
                break
            for j in jobs:
                path = _pick(j, "job_path")
                if not path or path in seen:
                    continue
                seen.add(path)
                out.append({"company": company, "title": _pick(j, "title"),
                            "location": _pick(j, "normalized_location", "location"),
                            "url": "https://www.amazon.jobs" + path,
                            "department": _pick(j, "job_category", "business_category"),
                            "posted_at": str(_pick(j, "posted_date"))[:10],
                            "source": "amazon"})
            _t.sleep(0.3)
    return out

def fetch_bcg(company="BCG"):
    body = {"lang": "en_us", "deviceType": "desktop", "country": "us", "pageName": "search-results",
            "ddoKey": "refineSearch", "from": 0, "jobs": True, "counts": True,
            "all_fields": ["category", "country", "state", "city"], "size": 100,
            "jdsource": "facets", "siteType": "external", "keywords": "intern", "global": True,
            "selected_fields": {}}
    raw = _post_hdr("https://careers.bcg.com/widgets", body,
                    {"User-Agent": UA["User-Agent"], "Content-Type": "application/json",
                     "Accept": "application/json"})
    jobs = json.loads(raw).get("refineSearch", {}).get("data", {}).get("jobs", [])
    return [{"company": company, "title": _pick(j, "title"),
             "location": _pick(j, "cityStateCountry", "city", "location"),
             "url": _pick(j, "applyUrl", "jobUrl") or f"https://careers.bcg.com/global/en/job/{_pick(j,'jobId','jobSeqNo')}",
             "department": _pick(j, "category"), "source": "bcg"} for j in jobs]

def fetch_rippling(company="Rippling"):
    data = json.loads(_get("https://api.rippling.com/platform/api/ats/v1/board/rippling/jobs"))
    jobs = data if isinstance(data, list) else data.get("jobs", data.get("results", []))
    return [{"company": company, "title": _pick(j, "name", "title"),
             "location": str(_pick(j, "workLocation", "location")),
             "url": _pick(j, "url", "applyUrl"), "department": str(_pick(j, "department")),
             "source": "rippling"} for j in jobs]

def fetch_manatal(company, org):
    out, url = [], f"https://core.api.manatal.com/open/v3/career-page/{org}/jobs/"
    for _ in range(5):
        data = json.loads(_get(url))
        for j in data.get("results", []):
            out.append({"company": company, "title": _pick(j, "position_name", "name", "title"),
                        "location": _pick(j, "location_display", "location", "city"),
                        "url": f"https://www.careers-page.com/{org}/job/{_pick(j, 'hash', 'slug', 'id')}",
                        "department": "", "source": f"manatal:{org}"})
        url = data.get("next")
        if not url:
            break
    return out

def _strip_utm(url):
    from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
    p = urlsplit(url)
    q = [(k, v) for k, v in parse_qsl(p.query) if not k.startswith("utm_")]
    return urlunsplit((p.scheme, p.netloc, p.path, urlencode(q), ""))

def _resolve_click(url, timeout=12):
    """Follow a simplify.jobs click-tracker redirect to the real ATS posting. The click
    URL matches liveness's job-path regex while some final career pages do not, so a row
    kept on the click URL can be falsely judged a pulled req (redirected_away) once the
    redirect lands somewhere without /job/ in the path. geturl() needs no body read.
    Resolution failure keeps the click URL — it still opens for a human."""
    try:
        req = urllib.request.Request(url, headers=UA)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return _strip_utm(r.geturl()) or url
    except (OSError, ValueError):        # URLError/timeout are OSError; bad URL is ValueError
        return url

# apmlist.org status enum, read from the site's own JS bundle (chunk 1252, 2026-08-27):
# {OPEN:1, SOON:2, NOT_YET:3, CLOSED:4}. Only OPEN is applyable; pre-open programs are
# the release calendar's job (calendar_research already cites apmlist as evidence).
_APMLIST_OPEN = "1"
_APMLIST_REC = re.compile(r'(?=\{"id":"[a-f0-9-]{36}","title":")')

def fetch_apmlist(company="APM List"):
    """apmlist.org — curated APM/PM program tracker (Simplify-backed). No public JSON
    endpoint; the records ride the Next.js RSC flight payload embedded in the homepage
    HTML. Each flat record ends with "status":N,"readGuide": — the split anchor
    (id-then-title) matches only top-level records, and truncating each chunk at
    "readGuide" keeps a record's field search from bleeding into trailing payload.
    Zero records TOTAL means the payload format changed and must surface as an error
    (counts -1 in health monitoring), never as a quiet 0 — zero OPEN rows is legitimate."""
    text = _get("https://apmlist.org", timeout=30).replace('\\"', '"')
    chunks = _APMLIST_REC.split(text)[1:]
    out, total, clicks = [], 0, []
    for c in chunks:
        c = c.split('"readGuide"')[0]
        title = re.match(r'\{"id":"[a-f0-9-]{36}","title":"((?:[^"\\]|\\.)*)"', c)
        comp = re.search(r'"company":\{"name":"((?:[^"\\]|\\.)*)"', c)
        url = re.search(r'"url":"(https://simplify\.jobs/jobs/click/[a-f0-9-]+)"', c)
        status = re.search(r'"status":(\d)', c)
        if not (title and comp and url and status):
            continue
        total += 1
        if status.group(1) != _APMLIST_OPEN:
            continue
        loc = re.search(r'"locations":\[\{"value":"((?:[^"\\]|\\.)*)"', c)
        sal = re.search(r'"min_annual_salary":(\d+),"max_annual_salary":(\d+)', c)
        pay = f"${int(sal.group(1)):,}–${int(sal.group(2)):,}/yr" if sal else ""
        clicks.append(url.group(1))
        out.append({"company": comp.group(1), "title": title.group(1),
                    "location": loc.group(1) if loc else "",
                    "url": "", "department": "Product",
                    "posted_at": "", "pay": pay, "source": "apmlist"})
    if total == 0:
        raise ValueError("apmlist: 0 records parsed from RSC payload — page format changed")
    # One redirect per open program, ~1s each: serially this was 61s of every poll.
    with ThreadPoolExecutor(8) as ex:
        for row, resolved in zip(out, ex.map(_resolve_click, clicks)):
            row["url"] = resolved
    return out

MD_ROW = re.compile(r"^\|(.+)\|\s*$")
LINK = re.compile(r"\[([^\]]*)\]\(([^)]+)\)|href=\"([^\"]+)\"")

def fetch_github_repo(repo, branches=("main", "dev", "master")):
    """Parse markdown tables in a job-list repo README. Rows -> postings."""
    text = None
    for br in branches:
        try:
            text = _get(f"https://raw.githubusercontent.com/{repo}/{br}/README.md")
            break
        except Exception:
            continue
    if text is None:
        return []
    out, last_company = [], ""
    for line in text.splitlines():
        m = MD_ROW.match(line.strip())
        if not m:
            continue
        cells = [c.strip() for c in m.group(1).split("|")]
        if len(cells) < 3 or set("".join(cells)) <= set("-: "):
            continue
        company = re.sub(r"\*|\[|\]\([^)]*\)|<[^>]+>", "", cells[0]).strip()
        if company in ("Company", "Name", ""):
            if company == "":
                company = last_company  # continuation row (↳)
            else:
                continue
        if company in ("↳",):
            company = last_company
        last_company = company or last_company
        raw_title = cells[1]
        tl = LINK.search(raw_title)
        link = ""
        if tl:
            title = tl.group(1) or ""
            link = tl.group(2) or ""
        else:
            title = raw_title
        title = re.sub(r"<[^>]+>|\*", "", title).strip()
        if not link:
            for c in cells[2:]:
                lm = LINK.search(c)
                if lm:
                    link = lm.group(2) or lm.group(3) or ""
                    if "http" in link:
                        break
        loc = re.sub(r"<[^>]+>", " ", cells[2]).strip() if len(cells) > 2 else ""
        if not title:
            continue
        out.append({"company": company, "title": title, "location": loc,
                    "url": link, "department": "", "source": f"github:{repo}"})
    return out

def _full_sweep(now=None):
    """True on the first poll of every sixth UTC hour (00, 06, 12, 18 at :00-:29)."""
    t = time.gmtime(now)
    return t.tm_hour % 6 == 0 and t.tm_min < 30


def fetch_microsoft(company="Microsoft"):
    """Microsoft careers (Eightfold PCSX search) — keyless JSON, US intern postings newest
    first. Added 2026-10-25: Microsoft had no direct source, only GitHub lists. The API
    answers a burst with plain-text "Please try again later", so pages are paced and a
    throttled page is retried once after a pause."""
    import urllib.parse, time as _t
    out, seen = [], set()
    # Results come newest first and the pacing below is mandatory, so walking all 20 pages
    # cost ~36s — the longest single job in the poll and most of its 60s budget
    # (measured 2026-12-03). A new posting lands on page one, so a normal poll reads the
    # 30 newest; the full walk still happens four times a day.
    for start in range(0, 200 if _full_sweep() else 30, 10):
        url = ("https://apply.careers.microsoft.com/api/pcsx/search?domain=microsoft.com"
               f"&query=intern&location={urllib.parse.quote('United States')}"
               f"&start={start}&sort_by=timestamp")
        data = None
        for attempt in range(2):
            try:
                data = json.loads(_get(url)).get("data") or {}
                break
            except (ValueError, urllib.error.HTTPError) as e:
                # The throttle also arrives as an HTTP 429 (2026-10-29: ~1 page in 3); before
                # this caught it, one throttled page killed the whole fetch → source went dark.
                if getattr(e, "code", 429) != 429:
                    raise
                if attempt == 0:
                    _t.sleep(8)
        if data is None:
            if not out:
                raise RuntimeError("microsoft pcsx throttled")
            break
        positions = data.get("positions") or []
        for j in positions:
            pid = j.get("id")
            if not pid or pid in seen:
                continue
            seen.add(pid)
            ts = j.get("postedTs")
            out.append({"company": company, "title": j.get("name", ""),
                        "location": "; ".join(j.get("standardizedLocations") or j.get("locations") or []),
                        "url": f"https://apply.careers.microsoft.com/careers/job/{pid}",
                        "department": j.get("department", ""),
                        "posted_at": time.strftime("%Y-%m-%d", time.gmtime(ts)) if ts else "",
                        "source": "microsoft"})
        if len(positions) < 10 or start + 10 >= int(data.get("count") or 0):
            break
        _t.sleep(1.5)
    return out

def fetch_apple(company="Apple"):
    """Apple's US internships search page. Server-rendered: the full result set rides in
    window.__staticRouterHydrationData, so a plain GET works — no CSRF token, no API key.
    Apple lists one row per location for the same positionId; collapse to one per req."""
    import time as _t
    out, by_pid = [], {}
    for page in range(1, 6):
        html = _get("https://jobs.apple.com/en-us/search?team=internships-STDNT-INTRN"
                    f"&location=united-states-USA&sort=newest&page={page}")
        m = re.search(r'__staticRouterHydrationData\s*=\s*JSON\.parse\("', html)
        if not m:
            break
        end = html.find('");', m.end())
        data = json.loads(json.loads('"' + html[m.end():end] + '"'))
        stack, search = [data], None
        while stack and search is None:
            o = stack.pop()
            if isinstance(o, dict):
                if "searchResults" in o:
                    search = o
                else:
                    stack.extend(o.values())
            elif isinstance(o, list):
                stack.extend(o)
        results = (search or {}).get("searchResults") or []
        for j in results:
            pid = j.get("positionId")
            locs = [l.get("name", "") for l in j.get("locations") or [] if l.get("name")]
            if pid in by_pid:
                by_pid[pid]["location"] = "; ".join(dict.fromkeys(by_pid[pid]["location"].split("; ") + locs))
                continue
            row = {"company": company, "title": j.get("postingTitle", ""),
                   "location": "; ".join(locs),
                   "url": f"https://jobs.apple.com/en-us/details/{pid}/{j.get('transformedPostingTitle', '')}",
                   "department": (j.get("team") or {}).get("teamName", ""),
                   "posted_at": str(j.get("postDateInGMT") or "")[:10], "source": "apple"}
            by_pid[pid] = row
            out.append(row)
        if len(results) < 20:
            break
        _t.sleep(1)
    return out

def fetch_all(sources, workers=12, budget=None):
    """Every ATS board and GitHub list, fetched concurrently (2026-10-27: the poll moved
    from every 2h to every 30min, and the serial loop took ~4 of the run's 6 minutes —
    six minutes a run would exhaust the free Actions quota). Results are merged back in
    config order, so which board's copy of a role arrives first is unchanged."""
    simple = {"greenhouse": fetch_greenhouse, "lever": fetch_lever, "ashby": fetch_ashby,
              "getro": fetch_getro, "manatal": fetch_manatal, "consider": fetch_consider,
              "workday": fetch_workday, "smartrecruiters": fetch_smartrecruiters,
              "eightfold": fetch_eightfold, "oraclecloud": fetch_oraclecloud}
    standalone = {"a16z": fetch_a16z, "amazon": fetch_amazon, "bcg": fetch_bcg,
                  "rippling": fetch_rippling, "speedrun": fetch_speedrun,
                  "apmlist": fetch_apmlist, "microsoft": fetch_microsoft, "apple": fetch_apple}
    jobs = []   # (count key, error label, thunk)
    for e in sources.get("ats", []):
        if e["ats"] in simple:
            extra = {k: e[k] for k in ("search", "facets") if k in e}     # workday only
            jobs.append((e["name"], e["name"],
                         lambda e=e, extra=extra: simple[e["ats"]](e["name"], e["token"], **extra)))
        elif e["ats"] in standalone:
            jobs.append((e["name"], e["name"], standalone[e["ats"]]))
    for repo in sources.get("github_repos", []):
        jobs.append((f"repo:{repo}", repo, lambda repo=repo: fetch_github_repo(repo)))

    def run(job):
        try:
            return job[2](), None
        except Exception as ex:
            return None, ex

    # Daemon threads and a wall-clock budget, not an executor: an executor waits for every
    # job, so one slow source set the length of the whole poll (fetch ran 15-54s run to run,
    # 2026-12-03) and the job must fit one billed minute. A source still running at the
    # budget is left behind for this run and read again in 30 minutes. It is reported and
    # counted as an error (-1): one slow run costs nothing, since the next good read resets
    # the streak, but a source that is ALWAYS too slow must raise the went-dark alarm after
    # 6 hours instead of going unread forever in silence. The 6-hourly deep sweep (Microsoft
    # walks 20 paced pages) gets a longer budget, or it would never finish.
    if budget is None:
        budget = 90 if _full_sweep() else 30
    import queue
    import threading
    results, todo, done = [None] * len(jobs), queue.Queue(), threading.Semaphore(0)
    for i in range(len(jobs)):
        todo.put(i)

    def worker():
        while True:
            try:
                i = todo.get_nowait()
            except queue.Empty:
                return
            results[i] = run(jobs[i])
            done.release()

    for _ in range(min(workers, len(jobs))):
        threading.Thread(target=worker, daemon=True).start()
    deadline = time.time() + budget
    for _ in jobs:
        if not done.acquire(timeout=max(0, deadline - time.time())):
            break

    postings, errors = [], []
    counts = {}  # per-source fetch count; -1 = errored (for health monitoring)
    for (key, label, _), res in zip(jobs, list(results)):
        if res is None:
            errors.append(f"{label}: still fetching at the {budget}s budget — skipped this run")
            counts[key] = -1
            continue
        got, err = res
        if err is not None:
            errors.append(f"{label}: {err}")
            counts[key] = -1
        else:
            postings.extend(got)
            counts[key] = len(got)
    return postings, errors, counts


def is_posting_live(url, timeout=12):
    """Is this posting still open? Adapted from career-ops' liveness doctrine (santifer/career-ops):
    never surface a dead listing — a closed role wastes the one thing an applicant can't get back.
    Conservative by design: only a definitive 404/410, or an ATS page that self-identifies as closed,
    counts as dead. Network trouble returns True, because a false 'dead' silently hides a real job."""
    if not url:
        return True
    try:
        req = urllib.request.Request(url, headers=UA, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read(60000).decode("utf-8", "replace").lower()
    except urllib.error.HTTPError as e:
        return e.code not in (404, 410)
    except Exception:
        return True
    # Marker list lives in radar/liveness.py (the digest's gate) so the two checks
    # cannot drift apart — one vocabulary for "this page says it is closed".
    from radar.liveness import DEAD_MARKERS
    return not any(m in body for m in DEAD_MARKERS)
