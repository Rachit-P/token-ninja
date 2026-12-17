"""The plan state machine in plan_lifecycle.py: allowed changes, refused ones, and their effects."""

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from token_ninja_api.models import Plan, PlanStatus
from token_ninja_api.plan_lifecycle import (
    TRANSITIONS,
    PlanAction,
    TransitionError,
    transition,
)

ANCHOR = datetime(2026, 1, 31, 9, 0, tzinfo=UTC)


def plan(status: PlanStatus, cadence: str = "daily", next_run_at: datetime = ANCHOR) -> Plan:
    return Plan(
        kind="sip",
        cadence=cadence,
        status=status,
        anchor_at=ANCHOR,
        next_run_at=next_run_at,
        paused_at=ANCHOR if status == PlanStatus.PAUSED else None,
    )


@pytest.mark.parametrize("status", list(PlanStatus))
@pytest.mark.parametrize("action", list(PlanAction))
def test_every_status_and_action_is_allowed_a_no_op_or_refused(status, action):
    row = plan(status)
    allowed = (status, action) in TRANSITIONS
    try:
        changed = transition(row, action, ANCHOR + timedelta(hours=1))
    except TransitionError:
        assert not allowed
        assert row.status == status  # a refused change leaves the plan alone
        return
    if allowed:
        assert changed
        assert row.status == TRANSITIONS[(status, action)]
    else:
        assert not changed
        assert row.status == status


def test_cancelled_is_final():
    for action in (PlanAction.PAUSE, PlanAction.RESUME):
        with pytest.raises(TransitionError):
            transition(plan(PlanStatus.CANCELLED), action, ANCHOR)


def test_pause_records_when():
    row = plan(PlanStatus.ACTIVE)
    now = ANCHOR + timedelta(hours=5)
    transition(row, PlanAction.PAUSE, now)
    assert row.paused_at == now


def test_resume_skips_to_the_next_run_after_now():
    row = plan(PlanStatus.PAUSED, next_run_at=ANCHOR + timedelta(days=1))
    transition(row, PlanAction.RESUME, ANCHOR + timedelta(days=4, hours=1))
    assert row.next_run_at == ANCHOR + timedelta(days=5)
    assert row.paused_at is None


def test_resume_on_a_run_time_runs_it():
    row = plan(PlanStatus.PAUSED)
    transition(row, PlanAction.RESUME, ANCHOR + timedelta(days=2))
    assert row.next_run_at == ANCHOR + timedelta(days=2)


def test_resume_keeps_monthly_plans_on_their_day():
    row = plan(PlanStatus.PAUSED, cadence="monthly")
    transition(row, PlanAction.RESUME, datetime(2026, 2, 10, tzinfo=UTC))
    assert row.next_run_at == datetime(2026, 2, 28, 9, 0, tzinfo=UTC)


def test_resume_never_goes_back_to_a_run_already_handled():
    """If the scheduler's clock is ahead, next_run_at can be past this server's 'now'."""
    ahead = ANCHOR + timedelta(days=3)
    row = plan(PlanStatus.PAUSED, next_run_at=ahead)
    transition(row, PlanAction.RESUME, ANCHOR + timedelta(days=1, hours=1))
    assert row.next_run_at == ahead


def test_cancel_clears_the_pause():
    row = plan(PlanStatus.PAUSED)
    transition(row, PlanAction.CANCEL, ANCHOR)
    assert row.paused_at is None


def test_only_the_lifecycle_module_writes_plan_status():
    """Status changes scattered across handlers are how implicit state machine bugs start."""
    src = Path(__file__).parents[1] / "src" / "token_ninja_api"
    writes = re.compile(r"\.status\s*=(?!=)")
    offenders = [
        f"{path.relative_to(src)}:{n}"
        for path in src.rglob("*.py")
        if path.name != "plan_lifecycle.py"
        for n, line in enumerate(path.read_text().splitlines(), 1)
        if writes.search(line) and "Plan(" not in line
    ]
    assert offenders == []
