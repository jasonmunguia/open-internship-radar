"""Self-heal must never swap a portfolio board for one company's ATS, or trust a near-empty guess."""
from radar import fetchers, self_heal


def _jobs(n):
    return [{"title": f"Job {i}"} for i in range(n)]


def test_portfolio_board_never_becomes_a_single_company_ats(monkeypatch):
    for name in ("fetch_greenhouse", "fetch_ashby", "fetch_lever", "fetch_smartrecruiters"):
        monkeypatch.setattr(fetchers, name, lambda c, t: _jobs(50))
    monkeypatch.setattr(fetchers, "fetch_consider", lambda c, t: (_ for _ in ()).throw(OSError("down")))
    assert self_heal.rediscover("Sequoia portfolio", "consider", "jobs.sequoiacap.com|sequoia-capital") is None
    assert self_heal.rediscover("Accel portfolio", "getro", "8672") is None


def test_dead_consider_host_moves_to_another_transport_same_board(monkeypatch):
    seen = []
    def fake(c, token):
        seen.append(token)
        if token.startswith("jobs.contrary.com"):
            raise OSError("timeout")
        return _jobs(3)
    monkeypatch.setattr(fetchers, "fetch_consider", fake)
    got = self_heal.rediscover("NEA portfolio", "consider", "jobs.contrary.com|nea")
    assert got == ("consider", '"jobs.bvp.com|nea"', 3)
    assert all(t.endswith("|nea") for t in seen)


def test_near_empty_guess_is_rejected(monkeypatch):
    monkeypatch.setattr(self_heal.time, "sleep", lambda s: None)
    for name in ("fetch_greenhouse", "fetch_ashby", "fetch_lever", "fetch_smartrecruiters"):
        monkeypatch.setattr(fetchers, name, lambda c, t: _jobs(1))
    assert self_heal.rediscover("Disney", "workday", "disney@wd5/disneycareer") is None


def test_real_move_is_still_found(monkeypatch):
    monkeypatch.setattr(self_heal.time, "sleep", lambda s: None)
    for name in ("fetch_greenhouse", "fetch_lever", "fetch_smartrecruiters"):
        monkeypatch.setattr(fetchers, name, lambda c, t: (_ for _ in ()).throw(OSError("404")))
    monkeypatch.setattr(fetchers, "fetch_ashby", lambda c, t: _jobs(40) if t == "shield" else [])
    assert self_heal.rediscover("Shield AI", "lever", "shieldai") == ("ashby", "shield", 40)
