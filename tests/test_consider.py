"""Consider boards: ask for the Intern seniority, page through, retry one stall."""
import json
import socket
import urllib.error

from radar import fetchers


class _Resp:
    def __init__(self, body, ctype="application/json"):
        self._b, self.headers = json.dumps(body).encode(), {"Content-Type": ctype}
    def read(self):
        return self._b
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False


class _Opener:
    def __init__(self, pages, fail_first=None):
        self.pages, self.bodies, self.fail_first = list(pages), [], fail_first
    def open(self, req, timeout=None):
        if self.fail_first:
            e, self.fail_first = self.fail_first, None
            raise e
        self.bodies.append(json.loads(req.data))
        return _Resp(self.pages.pop(0))


def _job(i):
    return {"companyName": f"Co{i}", "title": f"Intern {i}", "applyUrl": f"https://x/{i}"}


def _wire(monkeypatch, opener):
    monkeypatch.setattr(fetchers, "_consider_session", lambda host: (opener, "tok"))


def test_asks_for_intern_seniority_not_text(monkeypatch):
    op = _Opener([{"jobs": [_job(1)], "total": 1, "meta": {"size": 500}}])
    _wire(monkeypatch, op)
    out = fetchers.fetch_consider("NEA portfolio", "jobs.contrary.com|nea")
    q = op.bodies[0]["query"]
    assert q["jobSeniority"] == ["intern"] and "searchText" not in q
    assert op.bodies[0]["board"]["id"] == "nea"
    assert [p["company"] for p in out] == ["Co1"] and out[0]["source"] == "consider:nea"


def test_pages_through_sequence_until_total(monkeypatch):
    op = _Opener([{"jobs": [_job(1), _job(2)], "total": 3, "meta": {"sequence": "s1"}},
                  {"jobs": [_job(3)], "total": 3, "meta": {"sequence": "s2"}}])
    _wire(monkeypatch, op)
    out = fetchers.fetch_consider("B", "h|b")
    assert len(out) == 3 and len(op.bodies) == 2
    assert op.bodies[1]["meta"]["sequence"] == "s1"


def test_one_stall_is_retried(monkeypatch):
    op = _Opener([{"jobs": [_job(1)], "total": 1, "meta": {}}], fail_first=socket.timeout("The read operation timed out"))
    _wire(monkeypatch, op)
    assert len(fetchers.fetch_consider("B", "h|b")) == 1


def test_a_tls_stall_wrapped_in_urlerror_is_retried(monkeypatch):
    op = _Opener([{"jobs": [_job(1)], "total": 1, "meta": {}}],
                 fail_first=urllib.error.URLError(TimeoutError("_ssl.c:994: The handshake operation timed out")))
    _wire(monkeypatch, op)
    assert len(fetchers.fetch_consider("B", "h|b")) == 1


def test_a_real_error_is_not_retried(monkeypatch):
    op = _Opener([], fail_first=urllib.error.URLError("Name or service not known"))
    _wire(monkeypatch, op)
    try:
        fetchers.fetch_consider("B", "h|b")
    except urllib.error.URLError:
        return
    raise AssertionError("DNS failure must surface, not retry")


def test_html_body_names_the_real_fault(monkeypatch):
    class Op(_Opener):
        def open(self, req, timeout=None):
            return _Resp({}, ctype="text/html")
    _wire(monkeypatch, Op([]))
    try:
        fetchers.fetch_consider("B", "h|b")
    except ValueError as e:
        assert "no longer a Consider board" in str(e)
        return
    raise AssertionError("expected ValueError")
