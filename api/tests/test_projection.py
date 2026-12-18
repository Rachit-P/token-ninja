"""The dashboard's dry run of the scheduler: hand-picked cases plus properties for any plans."""

from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest
from hypothesis import given
from hypothesis import strategies as st

from token_ninja_api.models import PlanKind
from token_ninja_api.projection import (
    INSUFFICIENT,
    MISSED,
    PlanSnapshot,
    missed_while_paused,
    project,
)
from token_ninja_api.schedule import Cadence

NOW = datetime(2027, 1, 10, 12, 0, tzinfo=UTC)
CURRENCIES = {"USD": Decimal("100")}
VENDORS = {"gpu-cloud": Decimal("250"), "render-farm": Decimal("4")}


def sip(plan_id="sip", cadence=Cadence.WEEKLY, amount="10", at=NOW, **kw) -> PlanSnapshot:
    return PlanSnapshot(
        id=plan_id,
        kind=PlanKind.SIP,
        cadence=cadence,
        anchor_at=kw.pop("anchor", at),
        next_run_at=at,
        currency=kw.pop("currency", "USD"),
        amount=Decimal(amount),
    )


def swp(plan_id="swp", cadence=Cadence.WEEKLY, tokens="250", at=NOW, **kw) -> PlanSnapshot:
    return PlanSnapshot(
        id=plan_id,
        kind=PlanKind.SWP,
        cadence=cadence,
        anchor_at=kw.pop("anchor", at),
        next_run_at=at,
        vendor_id=kw.pop("vendor_id", "gpu-cloud"),
        tokens=Decimal(tokens),
    )


def run(plans, balance=0, days=30, catch_up=3):
    return project(plans, balance, CURRENCIES, VENDORS, NOW, NOW + timedelta(days=days), catch_up)


def test_no_plans_keeps_the_balance():
    p = run([], balance=1234)
    assert (p.runs, p.start_cents, p.end_cents, p.low_cents, p.low_at) == (
        [],
        1234,
        1234,
        1234,
        None,
    )


def test_weekly_sip_runs_and_balance_grows():
    p = run([sip(at=NOW + timedelta(days=1))], days=21)
    assert [r.scheduled_for for r in p.runs] == [NOW + timedelta(days=d) for d in (1, 8, 15)]
    assert [r.balance_after_cents for r in p.runs] == [100_000, 200_000, 300_000]
    assert (p.end_cents, p.in_cents, p.out_cents) == (300_000, 300_000, 0)
    assert not any(r.overdue for r in p.runs)


def test_a_sip_earlier_on_the_same_day_funds_a_later_swp():
    plans = [swp(at=NOW + timedelta(hours=2)), sip(at=NOW + timedelta(hours=1))]
    p = run(plans, days=1)
    assert [(r.kind, r.token_cents, r.skip_reason) for r in p.runs] == [
        (PlanKind.SIP, 100_000, None),
        (PlanKind.SWP, -25_000, None),
    ]
    assert p.end_cents == 75_000


def test_a_withdrawal_the_balance_cant_cover_is_skipped_and_the_rest_continue():
    # 300 tokens covers one 250-token spend; the second is skipped, a SIP then refills.
    plans = [
        swp(cadence=Cadence.DAILY, at=NOW + timedelta(hours=1)),
        sip(at=NOW + timedelta(days=1, hours=2)),
    ]
    p = run(plans, balance=30_000, days=2)
    assert [(r.kind, r.token_cents, r.skip_reason) for r in p.runs] == [
        (PlanKind.SWP, -25_000, None),
        (PlanKind.SWP, 0, INSUFFICIENT),
        (PlanKind.SIP, 100_000, None),
    ]
    assert (p.low_cents, p.low_at) == (5_000, NOW + timedelta(hours=1))
    assert p.end_cents == 105_000


def test_runs_at_the_same_moment_keep_the_plans_order():
    plans = [swp(at=NOW + timedelta(hours=1)), sip(at=NOW + timedelta(hours=1))]
    p = run(plans, days=1)
    assert [r.skip_reason for r in p.runs] == [INSUFFICIENT, None]


def test_overdue_runs_beyond_the_catch_up_limit_are_missed():
    # The scheduler was down for 5 days: like scheduler.py, only the latest 3 would post.
    plan = sip(cadence=Cadence.DAILY, at=NOW - timedelta(days=4, hours=1))
    p = run([plan], days=1, catch_up=3)
    assert [(r.overdue, r.skip_reason) for r in p.runs] == [
        (True, MISSED),
        (True, MISSED),
        (True, None),
        (True, None),
        (True, None),
        (False, None),
    ]
    times = [r.scheduled_for for r in p.runs]
    assert times == sorted(set(times))  # no run counted twice at the overdue/future boundary


def test_a_run_due_exactly_now_is_counted_once():
    p = run([sip(cadence=Cadence.DAILY, anchor=NOW - timedelta(days=1), at=NOW)], days=2)
    assert [r.scheduled_for for r in p.runs] == [NOW + timedelta(days=d) for d in (0, 1, 2)]
    assert p.runs[0].overdue


@pytest.mark.parametrize(
    "plan, reason",
    [
        (sip(currency="GBP"), "Unknown currency: GBP"),
        (sip(amount="0.00001"), "Amount is too small to buy any tokens"),
        (swp(vendor_id="gone"), "Unknown vendor: gone"),
        (swp(tokens="0.01"), "Too few tokens to buy any compute"),
        (swp(tokens="4.001", vendor_id="render-farm"), "tokens can have at most 2 decimal places"),
    ],
)
def test_runs_that_cant_post_at_any_balance_are_skipped(plan, reason):
    p = run([plan], balance=10**9, days=1)
    assert [(r.token_cents, r.skip_reason) for r in p.runs] == [(0, reason)]


def test_until_before_now_is_refused():
    with pytest.raises(ValueError):
        project([], 0, CURRENCIES, VENDORS, NOW, NOW - timedelta(seconds=1), 3)


def test_missed_while_paused_counts_run_times_that_passed():
    anchor = NOW - timedelta(days=10)
    assert missed_while_paused(anchor, Cadence.DAILY, NOW - timedelta(days=3), NOW) == 4
    assert missed_while_paused(anchor, Cadence.DAILY, NOW + timedelta(hours=1), NOW) == 0


plan_strategy = st.builds(
    lambda kind, cadence, offset_h, size: (sip if kind == "sip" else swp)(
        plan_id=f"{kind}-{offset_h}-{size}",
        cadence=cadence,
        at=NOW + timedelta(hours=offset_h),
        **({"amount": str(size)} if kind == "sip" else {"tokens": str(size * 10)}),
    ),
    st.sampled_from(["sip", "swp"]),
    st.sampled_from(list(Cadence)),
    st.integers(min_value=-200, max_value=500),
    st.integers(min_value=1, max_value=50),
)


@given(st.lists(plan_strategy, max_size=6), st.integers(min_value=0, max_value=10**7))
def test_projection_invariants(plans, balance):
    p = run(plans, balance=balance, days=30)
    # Never overdrawn, exactly like the ledger.
    assert all(r.balance_after_cents >= 0 for r in p.runs)
    # The totals add up, run by run.
    assert p.end_cents == balance + p.in_cents - p.out_cents
    running = balance
    for r in p.runs:
        running += r.token_cents
        assert r.balance_after_cents == running
        assert (r.token_cents == 0) == (r.skip_reason is not None)
    # Oldest first, and nothing past the window.
    times = [r.scheduled_for for r in p.runs]
    assert times == sorted(times)
    assert all(t <= NOW + timedelta(days=30) for t in times)
    assert p.low_cents == min([balance, *(r.balance_after_cents for r in p.runs)])
