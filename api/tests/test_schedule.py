"""Run-time math for recurring plans: hand-picked cases plus properties for any anchor."""

from datetime import UTC, datetime, timedelta, timezone

import pytest
from hypothesis import given
from hypothesis import strategies as st

from token_ninja_api.schedule import (
    Cadence,
    due_runs,
    first_index_at_or_after,
    next_run_at_or_after,
    occurrence,
)


def utc(*args: int) -> datetime:
    return datetime(*args, tzinfo=UTC)


def test_monthly_clamps_to_short_months_without_drifting():
    anchor = utc(2027, 1, 31, 9, 30)
    runs = [occurrence(anchor, Cadence.MONTHLY, n) for n in range(4)]
    assert runs == [
        utc(2027, 1, 31, 9, 30),
        utc(2027, 2, 28, 9, 30),
        utc(2027, 3, 31, 9, 30),  # back to the 31st, not stuck on the 28th
        utc(2027, 4, 30, 9, 30),
    ]


def test_monthly_uses_29_february_in_leap_years_and_crosses_years():
    anchor = utc(2027, 11, 30)
    assert occurrence(anchor, Cadence.MONTHLY, 3) == utc(2028, 2, 29)
    assert occurrence(anchor, Cadence.MONTHLY, 14) == utc(2029, 1, 30)


def test_daily_and_weekly_steps():
    anchor = utc(2027, 3, 1, 8)
    assert occurrence(anchor, Cadence.DAILY, 2) == utc(2027, 3, 3, 8)
    assert occurrence(anchor, Cadence.WEEKLY, 2) == utc(2027, 3, 15, 8)


def test_next_run_is_inclusive_of_the_moment():
    anchor = utc(2027, 1, 1)
    assert next_run_at_or_after(anchor, Cadence.DAILY, utc(2027, 1, 3)) == utc(2027, 1, 3)
    assert next_run_at_or_after(anchor, Cadence.DAILY, utc(2027, 1, 3, 0, 0, 1)) == utc(2027, 1, 4)
    assert next_run_at_or_after(anchor, Cadence.DAILY, utc(2026, 1, 1)) == anchor


def test_due_runs_lists_every_missed_run_oldest_first():
    anchor = utc(2027, 1, 1, 12)
    runs = due_runs(anchor, Cadence.DAILY, utc(2027, 1, 3, 12), utc(2027, 1, 5, 13))
    assert runs == [utc(2027, 1, 3, 12), utc(2027, 1, 4, 12), utc(2027, 1, 5, 12)]
    assert due_runs(anchor, Cadence.DAILY, utc(2027, 1, 6, 12), utc(2027, 1, 5, 13)) == []


def test_rejects_naive_or_non_utc_times():
    with pytest.raises(ValueError, match="UTC"):
        occurrence(datetime(2027, 1, 1), Cadence.DAILY, 0)
    with pytest.raises(ValueError, match="UTC"):
        occurrence(utc(2027, 1, 1).astimezone(timezone(timedelta(hours=5))), Cadence.DAILY, 0)
    with pytest.raises(ValueError, match="negative"):
        occurrence(utc(2027, 1, 1), Cadence.DAILY, -1)


anchors = st.datetimes(min_value=datetime(2000, 1, 1), max_value=datetime(2100, 1, 1)).map(
    lambda d: d.replace(microsecond=0, tzinfo=UTC)
)
cadences = st.sampled_from(list(Cadence))
offsets = st.timedeltas(min_value=timedelta(0), max_value=timedelta(days=3000))


@given(anchors, cadences, st.integers(min_value=0, max_value=500))
def test_runs_strictly_increase(anchor, cadence, n):
    assert occurrence(anchor, cadence, n) < occurrence(anchor, cadence, n + 1)


@given(anchors, st.integers(min_value=0, max_value=1200))
def test_monthly_keeps_the_anchor_day_whenever_the_month_has_it(anchor, n):
    run = occurrence(anchor, Cadence.MONTHLY, n)
    assert run.time() == anchor.time()
    if run.day != anchor.day:
        # Only when the month is too short, and then on its last day.
        assert anchor.day > run.day
        assert (run + timedelta(days=1)).month != run.month


@given(anchors, cadences, offsets)
def test_first_index_finds_the_first_run_at_or_after_any_moment(anchor, cadence, offset):
    moment = anchor + offset
    n = first_index_at_or_after(anchor, cadence, moment)
    assert occurrence(anchor, cadence, n) >= moment
    if n > 0:
        assert occurrence(anchor, cadence, n - 1) < moment
