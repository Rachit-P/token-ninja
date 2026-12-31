"""The scheduler: due runs post to the ledger exactly once, catch up after downtime, and skip
runs that can't post instead of getting stuck."""

from datetime import datetime, timedelta

import pytest
from sqlalchemy import select

from token_ninja_api import scheduler
from token_ninja_api.models import Plan, PlanRun
from token_ninja_api.routers import plans as plans_router
from token_ninja_api.scheduler import MISSED, run_due_plans, run_key


@pytest.fixture
def account(client) -> str:
    return client.post("/v1/accounts", json={"name": "lab"}).json()["id"]


def make_plan(client, account, **body) -> dict:
    res = client.post(f"/v1/accounts/{account}/plans", json=body)
    assert res.status_code == 201, res.text
    return res.json()


def anchor(plan: dict) -> datetime:
    return datetime.fromisoformat(plan["anchor_at"])


def balance(client, account) -> str:
    return client.get(f"/v1/accounts/{account}").json()["balance"]


def runs(client, account, plan) -> list[dict]:
    return client.get(f"/v1/accounts/{account}/plans/{plan['id']}/runs").json()["runs"]


def test_a_due_sip_buys_tokens_once(client, factory, account):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="10")
    now = anchor(plan) + timedelta(minutes=1)

    summary = run_due_plans(factory, now)
    assert (summary.plans, summary.posted, summary.skipped) == (1, 1, 0)
    assert balance(client, account) == "1000.00"

    # Running again at the same moment, or a little later, does nothing more.
    assert run_due_plans(factory, now).plans == 0
    assert run_due_plans(factory, now + timedelta(hours=23)).plans == 0
    assert balance(client, account) == "1000.00"

    entry = client.get(f"/v1/accounts/{account}/ledger").json()["entries"][0]
    assert entry["plan_id"] == plan["id"]
    [run] = runs(client, account, plan)
    assert run["status"] == "posted"
    assert run["ledger_entry_id"] == entry["id"]
    assert run["scheduled_for"] == plan["anchor_at"]

    updated = client.get(f"/v1/accounts/{account}/plans/{plan['id']}").json()
    assert datetime.fromisoformat(updated["next_run_at"]) == anchor(plan) + timedelta(days=1)


def test_a_new_amount_applies_from_the_next_run_and_keeps_past_ones(client, factory, account):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="10")
    run_due_plans(factory, anchor(plan))
    res = client.patch(f"/v1/accounts/{account}/plans/{plan['id']}", json={"amount": "15"})
    assert res.status_code == 200

    # Changing the amount doesn't make the plan run again for a time already handled.
    assert run_due_plans(factory, anchor(plan)).plans == 0
    assert run_due_plans(factory, anchor(plan) + timedelta(days=1)).posted == 1
    entries = client.get(f"/v1/accounts/{account}/ledger").json()["entries"]
    assert [e["tokens"] for e in entries] == ["1500.00", "1000.00"]


def test_nothing_runs_before_the_start(client, factory, account):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="10")
    assert run_due_plans(factory, anchor(plan) - timedelta(seconds=1)).plans == 0


def test_catch_up_posts_only_the_latest_missed_runs(client, factory, account):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    # The scheduler was down for 9 days: runs 0..9 are due.
    summary = run_due_plans(factory, anchor(plan) + timedelta(days=9, hours=1), max_catch_up=3)
    assert (summary.posted, summary.skipped) == (3, 7)
    assert balance(client, account) == "300.00"
    history = runs(client, account, plan)
    assert [r["status"] for r in history] == ["posted"] * 3 + ["skipped"] * 7
    assert {r["reason"] for r in history[3:]} == {MISSED}


def test_swp_spends_and_skips_when_the_balance_is_short(client, factory, account):
    client.post(f"/v1/accounts/{account}/purchases", json={"currency": "USD", "amount": "5"})
    plan = make_plan(
        client, account, kind="swp", cadence="daily", vendor_id="gpu-cloud", tokens="250"
    )
    start = anchor(plan)

    run_due_plans(factory, start + timedelta(days=1, minutes=1))  # runs 0 and 1: 500 tokens
    assert balance(client, account) == "0.00"
    summary = run_due_plans(factory, start + timedelta(days=2, minutes=1))
    assert (summary.posted, summary.skipped) == (0, 1)
    assert runs(client, account, plan)[0]["reason"] == "Insufficient balance"

    # The plan keeps going: once there are tokens again, the next run posts.
    client.post(f"/v1/accounts/{account}/purchases", json={"currency": "USD", "amount": "5"})
    assert run_due_plans(factory, start + timedelta(days=3, minutes=1)).posted == 1
    assert balance(client, account) == "250.00"


def test_paused_and_cancelled_plans_do_not_run(client, factory, account):
    a = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    b = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    client.patch(f"/v1/accounts/{account}/plans/{a['id']}", json={"status": "paused"})
    client.delete(f"/v1/accounts/{account}/plans/{b['id']}")
    assert run_due_plans(factory, anchor(a) + timedelta(days=5)).plans == 0
    assert balance(client, account) == "0.00"


def test_resuming_does_not_back_fill_runs_missed_while_paused(
    client, factory, account, monkeypatch
):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    start = anchor(plan)
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    assert run_due_plans(factory, start + timedelta(minutes=1)).posted == 1

    monkeypatch.setattr(plans_router, "utc_now", lambda: start + timedelta(hours=2))
    client.patch(url, json={"status": "paused"})
    # Five days go by; the scheduler keeps running but leaves the plan alone.
    for day in range(1, 6):
        assert run_due_plans(factory, start + timedelta(days=day, minutes=1)).plans == 0

    monkeypatch.setattr(plans_router, "utc_now", lambda: start + timedelta(days=5, hours=2))
    resumed = client.patch(url, json={"status": "active"}).json()
    assert datetime.fromisoformat(resumed["next_run_at"]) == start + timedelta(days=6)
    # Nothing is due straight after the resume: the five paused runs are not made up.
    assert run_due_plans(factory, start + timedelta(days=5, hours=3)).plans == 0
    assert run_due_plans(factory, start + timedelta(days=6, minutes=1)).posted == 1

    assert balance(client, account) == "200.00"
    history = runs(client, account, plan)
    assert [(r["status"], datetime.fromisoformat(r["scheduled_for"])) for r in history] == [
        ("posted", start + timedelta(days=6)),
        ("posted", start),
    ]


def test_a_plan_paused_after_the_scheduler_listed_it_does_not_run(client, factory, account):
    """run_plan checks the status again under the row lock, so a pause that lands between the
    scheduler's due query and its run of the plan still wins."""
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    client.patch(f"/v1/accounts/{account}/plans/{plan['id']}", json={"status": "paused"})
    with factory() as session:
        assert scheduler.run_plan(session, plan["id"], anchor(plan) + timedelta(days=1), 3) == []
    assert balance(client, account) == "0.00"


def test_a_crash_mid_run_rolls_back_so_the_rerun_is_clean(client, factory, account, monkeypatch):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    now = anchor(plan) + timedelta(days=1, minutes=1)

    real = scheduler._post_run
    calls = 0

    def crash_on_second_run(session, plan_row, when):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("power cut")
        return real(session, plan_row, when)

    monkeypatch.setattr(scheduler, "_post_run", crash_on_second_run)
    summary = run_due_plans(factory, now)
    assert (summary.plans, summary.failed) == (0, 1)
    assert balance(client, account) == "0.00"  # the first run's entry was rolled back too
    assert runs(client, account, plan) == []

    monkeypatch.setattr(scheduler, "_post_run", real)
    assert run_due_plans(factory, now).posted == 2
    assert balance(client, account) == "200.00"


def test_a_run_already_in_the_ledger_is_not_posted_twice(client, factory, account):
    """If a run's entry exists (say, posted by an older scheduler), the key makes it a replay."""
    plan = make_plan(client, account, kind="sip", cadence="weekly", currency="USD", amount="1")
    key = run_key(plan["id"], anchor(plan))
    client.post(
        f"/v1/accounts/{account}/purchases",
        json={"currency": "USD", "amount": "1"},
        headers={"Idempotency-Key": key},
    )
    assert run_due_plans(factory, anchor(plan)).posted == 1
    assert balance(client, account) == "100.00"


def test_a_vendor_removed_after_the_plan_was_made_skips_the_run(client, factory, account):
    client.post(f"/v1/accounts/{account}/purchases", json={"currency": "USD", "amount": "10"})
    plan = make_plan(
        client, account, kind="swp", cadence="weekly", vendor_id="llm-api", tokens="300"
    )
    with factory() as session:
        from token_ninja_api.models import Vendor

        vendor = session.get(Vendor, "llm-api")
        assert vendor is not None
        vendor.active = False
        session.commit()
    run_due_plans(factory, anchor(plan))
    assert runs(client, account, plan)[0]["reason"] == "Unknown vendor: llm-api"


def test_run_records_are_unique_per_run_time(factory, client, account):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    run_due_plans(factory, anchor(plan) + timedelta(days=2))
    with factory() as session:
        times = list(session.scalars(select(PlanRun.scheduled_for)))
        assert len(times) == len(set(times)) == 3
        assert session.get(Plan, plan["id"]) is not None


def test_cli_runs_one_pass(client, factory, account, monkeypatch):
    make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    monkeypatch.setattr(scheduler, "get_session_factory", lambda: factory)
    scheduler.main(["--once"])
    assert balance(client, account) == "100.00"


def test_one_broken_plan_does_not_stop_the_others(client, factory, account, monkeypatch):
    """The most overdue plan is handled first; if it crashed the pass, nothing would ever run."""
    broken = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    healthy = make_plan(client, account, kind="sip", cadence="daily", currency="EUR", amount="1")
    real = scheduler._post_run

    def crash_for_broken(session, plan_row, when):
        if plan_row.id == broken["id"]:
            raise RuntimeError("bad row")
        return real(session, plan_row, when)

    monkeypatch.setattr(scheduler, "_post_run", crash_for_broken)
    now = anchor(healthy) + timedelta(minutes=1)
    summary = run_due_plans(factory, now)
    assert (summary.plans, summary.posted, summary.failed) == (1, 1, 1)
    assert len(runs(client, account, healthy)) == 1
    assert runs(client, account, broken) == []

    # The broken plan is still due, so it is retried once whatever broke it is fixed.
    monkeypatch.setattr(scheduler, "_post_run", real)
    assert run_due_plans(factory, now).posted == 1
    assert len(runs(client, account, broken)) == 1


def test_a_run_time_that_is_already_recorded_does_not_wedge_the_plan(client, factory, account):
    """Before, the duplicate insert failed the transaction, next_run_at never moved, and every
    later pass hit the same error. This can happen when a plan is resumed by an API server whose
    clock is behind the scheduler's, so next_run_at goes back to a run that was already made."""
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="1")
    start = anchor(plan)
    assert run_due_plans(factory, start + timedelta(minutes=1)).posted == 1
    with factory() as session:
        row = session.get(Plan, plan["id"])
        assert row is not None
        row.next_run_at = start  # points back at the run that was already posted
        session.commit()

    summary = run_due_plans(factory, start + timedelta(days=1, minutes=1))
    assert (summary.plans, summary.posted) == (1, 1)
    assert balance(client, account) == "200.00"
    history = runs(client, account, plan)
    assert [datetime.fromisoformat(r["scheduled_for"]) for r in history] == [
        start + timedelta(days=1),
        start,
    ]
    updated = client.get(f"/v1/accounts/{account}/plans/{plan['id']}").json()
    assert datetime.fromisoformat(updated["next_run_at"]) == start + timedelta(days=2)


def test_the_scheduler_loop_survives_a_failed_pass(monkeypatch, factory):
    """A pass that raises (say, the database is restarting) is logged; the loop goes on."""
    passes = 0

    def flaky_pass(_factory):
        nonlocal passes
        passes += 1
        if passes == 1:
            raise scheduler.OperationalError("SELECT 1", {}, Exception("connection refused"))
        return scheduler.PassSummary()

    class Stop(Exception):
        pass

    def sleep(_seconds):
        if passes >= 2:
            raise Stop

    monkeypatch.setattr(scheduler, "get_session_factory", lambda: factory)
    monkeypatch.setattr(scheduler, "run_due_plans", flaky_pass)
    monkeypatch.setattr(scheduler.time, "sleep", sleep)
    with pytest.raises(Stop):
        scheduler.main(["--interval", "0.01"])
    assert passes == 2


def test_once_mode_exits_non_zero_when_a_plan_failed(monkeypatch, factory):
    monkeypatch.setattr(scheduler, "get_session_factory", lambda: factory)
    monkeypatch.setattr(scheduler, "run_due_plans", lambda _f: scheduler.PassSummary(failed=1))
    with pytest.raises(SystemExit) as exc:
        scheduler.main(["--once"])
    assert exc.value.code == 1


@pytest.mark.parametrize("value", ["0", "-1"])
def test_max_catch_up_must_be_at_least_one(monkeypatch, value):
    from pydantic import ValidationError

    from token_ninja_api.settings import Settings

    monkeypatch.setenv("TOKEN_NINJA_SCHEDULER_MAX_CATCH_UP", value)
    with pytest.raises(ValidationError):
        Settings()


def test_a_run_the_owner_skipped_never_posts(client, factory, account):
    plan = make_plan(client, account, kind="sip", cadence="daily", currency="USD", amount="10")
    url = f"/v1/accounts/{account}/plans/{plan['id']}/skip"
    assert client.post(url, json={"run_at": plan["next_run_at"]}).status_code == 200

    assert run_due_plans(factory, anchor(plan) + timedelta(hours=1)).plans == 0
    assert balance(client, account) == "0.00"
    run_due_plans(factory, anchor(plan) + timedelta(days=1))
    assert balance(client, account) == "1000.00"

    # The second run has posted, so it is too late to skip it.
    second = (anchor(plan) + timedelta(days=1)).isoformat()
    res = client.post(url, json={"run_at": second})
    assert (res.status_code, res.json()["detail"]) == (409, "That run has already happened")
