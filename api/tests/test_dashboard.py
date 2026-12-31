"""The plan dashboard endpoint: upcoming runs, projected balance, missed and paused instalments."""

from datetime import datetime, timedelta

import pytest

from token_ninja_api.routers import dashboard as dashboard_router
from token_ninja_api.routers import plans as plans_router
from token_ninja_api.scheduler import run_due_plans


@pytest.fixture
def account(client) -> str:
    return client.post("/v1/accounts", json={"name": "lab"}).json()["id"]


def make_plan(client, account, **body) -> dict:
    res = client.post(f"/v1/accounts/{account}/plans", json=body)
    assert res.status_code == 201, res.text
    return res.json()


def dashboard(client, account, **params) -> dict:
    res = client.get(f"/v1/accounts/{account}/plan-dashboard", params=params)
    assert res.status_code == 200, res.text
    return res.json()


def at(monkeypatch, moment: datetime) -> None:
    """Pretends it is `moment` for the dashboard and for plan changes."""
    monkeypatch.setattr(dashboard_router, "utc_now", lambda: moment)
    monkeypatch.setattr(plans_router, "utc_now", lambda: moment)


def test_empty_account(client, account):
    d = dashboard(client, account)
    assert d["balance"] == d["projected_balance"] == d["lowest_balance"] == "0.00"
    assert (d["upcoming"], d["paused"], d["missed"], d["upcoming_truncated"]) == ([], [], [], False)
    assert datetime.fromisoformat(d["until"]) - datetime.fromisoformat(d["as_of"]) == timedelta(
        days=30
    )


def test_unknown_account_and_bad_window(client, account):
    assert client.get("/v1/accounts/nope/plan-dashboard").status_code == 404
    for days in (0, 91):
        res = client.get(f"/v1/accounts/{account}/plan-dashboard", params={"days": days})
        assert res.status_code == 422


def test_upcoming_runs_and_projected_balance(client, factory, account, monkeypatch):
    sip = make_plan(client, account, kind="sip", cadence="weekly", currency="USD", amount="10")
    swp = make_plan(
        client, account, kind="swp", cadence="weekly", vendor_id="gpu-cloud", tokens="400"
    )
    start = datetime.fromisoformat(sip["anchor_at"])
    run_due_plans(factory, start + timedelta(minutes=1))  # SIP buys 1000, SWP spends 400
    at(monkeypatch, start + timedelta(minutes=2))

    d = dashboard(client, account, days=14)
    assert d["balance"] == "600.00"
    assert [(r["plan_id"], r["tokens"], r["balance_after"]) for r in d["upcoming"]] == [
        (sip["id"], "1000.00", "1600.00"),
        (swp["id"], "-400.00", "1200.00"),
        (sip["id"], "1000.00", "2200.00"),
        (swp["id"], "-400.00", "1800.00"),
    ]
    assert (d["projected_balance"], d["projected_in"], d["projected_out"]) == (
        "1800.00",
        "2000.00",
        "800.00",
    )
    assert d["lowest_balance"] == "600.00" and d["lowest_at"] is None
    assert not any(r["overdue"] or r["skip_reason"] for r in d["upcoming"])


def test_a_spend_the_balance_cant_cover_shows_as_skipped(client, account, monkeypatch):
    plan = make_plan(
        client, account, kind="swp", cadence="daily", vendor_id="gpu-cloud", tokens="250"
    )
    at(monkeypatch, datetime.fromisoformat(plan["anchor_at"]))
    d = dashboard(client, account, days=2)
    assert [r["skip_reason"] for r in d["upcoming"]] == ["Not enough tokens at that point"] * 3
    assert d["upcoming"][0]["overdue"] is True
    assert d["projected_balance"] == "0.00"


def test_paused_plans_and_missed_runs(client, factory, account, monkeypatch):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    start = datetime.fromisoformat(plan["anchor_at"])
    # The scheduler was off for 5 days: 3 runs catch up, 2 are recorded as missed.
    run_due_plans(factory, start + timedelta(days=4, minutes=1), max_catch_up=3)
    at(monkeypatch, start + timedelta(days=4, minutes=2))
    client.patch(f"/v1/accounts/{account}/plans/{plan['id']}", json={"status": "paused"})

    at(monkeypatch, start + timedelta(days=7, hours=1))
    d = dashboard(client, account)
    assert d["upcoming"] == []
    [paused] = d["paused"]
    assert paused["plan_id"] == plan["id"]
    assert paused["missed_runs"] == 3  # days 5, 6 and 7
    assert datetime.fromisoformat(paused["resumes_at"]) == start + timedelta(days=8)
    assert [datetime.fromisoformat(m["scheduled_for"]) for m in d["missed"]] == [
        start + timedelta(days=1),
        start,
    ]
    assert {m["reason"] for m in d["missed"]} == {"Missed while the scheduler was not running"}

    # Missed runs older than the window drop off; cancelled plans leave the dashboard.
    assert dashboard(client, account, days=6)["missed"] == []
    client.delete(f"/v1/accounts/{account}/plans/{plan['id']}")
    d = dashboard(client, account)
    assert (d["paused"], d["missed"]) == ([], [])


def test_long_windows_are_truncated_but_totals_count_everything(client, account, monkeypatch):
    for _ in range(3):
        make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    monkeypatch.setattr(dashboard_router, "MAX_UPCOMING", 10)
    d = dashboard(client, account, days=90)
    assert len(d["upcoming"]) == 10 and d["upcoming_truncated"] is True
    assert d["projected_in"] == d["projected_balance"]
    assert float(d["projected_in"]) >= 90 * 3 * 100


def test_says_when_plans_take_the_balance_below_the_alert(client, account, monkeypatch):
    client.post(f"/v1/accounts/{account}/purchases", json={"currency": "USD", "amount": "10"})
    plan = make_plan(
        client, account, kind="swp", cadence="daily", vendor_id="gpu-cloud", tokens="250"
    )
    start = datetime.fromisoformat(plan["anchor_at"])
    at(monkeypatch, start)
    assert dashboard(client, account)["low_balance_at"] is None  # no alert set

    def low_balance_at(alert: str, **params) -> str | None:
        client.patch(f"/v1/accounts/{account}", json={"low_balance_alert": alert})
        d = dashboard(client, account, **params)
        assert d["low_balance_alert"] == f"{alert}.00"
        return d["low_balance_at"]

    # 1000 tokens, 250 a day from now: 750, 500, 250, 0. Reaching the alert exactly is not below it.
    third_run = low_balance_at("500")
    assert third_run and datetime.fromisoformat(third_run) == start + timedelta(days=2)
    assert low_balance_at("500", days=1) is None  # not within this window
    assert low_balance_at("1001") is None  # below it already, nothing to predict


def test_a_run_the_owner_skipped_is_neither_upcoming_nor_missed(client, account):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    before = dashboard(client, account, days=7)
    client.post(
        f"/v1/accounts/{account}/plans/{plan['id']}/skip", json={"run_at": plan["next_run_at"]}
    )
    after = dashboard(client, account, days=7)
    assert after["upcoming"][0]["scheduled_for"] == before["upcoming"][1]["scheduled_for"]
    assert len(after["upcoming"]) == len(before["upcoming"]) - 1
    assert after["missed"] == []
