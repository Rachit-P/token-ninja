"""When a recurring plan runs. Pure date math, no database, so it is easy to test exhaustively.

Every run time is computed from the plan's first run (its anchor) and a run number, never from the
previous run. That keeps monthly plans from drifting: a plan anchored on 31 January runs on
28 or 29 February and then on 31 March again, not on the 28th forever after.

All times are UTC.
"""

from calendar import monthrange
from datetime import UTC, datetime, timedelta
from enum import StrEnum


class Cadence(StrEnum):
    DAILY = "daily"
    WEEKLY = "weekly"
    MONTHLY = "monthly"


_FIXED_STEP = {Cadence.DAILY: timedelta(days=1), Cadence.WEEKLY: timedelta(weeks=1)}


def _require_utc(value: datetime, name: str) -> None:
    if value.tzinfo is None or value.utcoffset() != timedelta(0):
        raise ValueError(f"{name} must be a timezone-aware UTC datetime")


def _add_months(anchor: datetime, months: int) -> datetime:
    month_index = anchor.month - 1 + months
    year, month = anchor.year + month_index // 12, month_index % 12 + 1
    # Clamp to the month's last day: the 31st becomes the 30th, or 28th or 29th in February.
    day = min(anchor.day, monthrange(year, month)[1])
    return anchor.replace(year=year, month=month, day=day)


def occurrence(anchor: datetime, cadence: Cadence, n: int) -> datetime:
    """The plan's run number `n`, counting the anchor itself as run 0."""
    _require_utc(anchor, "anchor")
    if n < 0:
        raise ValueError("n must not be negative")
    if cadence is Cadence.MONTHLY:
        return _add_months(anchor, n)
    return anchor + _FIXED_STEP[cadence] * n


def first_index_at_or_after(anchor: datetime, cadence: Cadence, moment: datetime) -> int:
    """The number of the plan's first run at or after `moment`."""
    _require_utc(anchor, "anchor")
    _require_utc(moment, "moment")
    if moment <= anchor:
        return 0
    if cadence is Cadence.MONTHLY:
        # The month difference is a lower bound off by at most one; step forward from it.
        n = max(0, (moment.year - anchor.year) * 12 + moment.month - anchor.month - 1)
    else:
        n = (moment - anchor) // _FIXED_STEP[cadence]
    while occurrence(anchor, cadence, n) < moment:
        n += 1
    return n


def next_run_at_or_after(anchor: datetime, cadence: Cadence, moment: datetime) -> datetime:
    """The plan's first run time at or after `moment`."""
    return occurrence(anchor, cadence, first_index_at_or_after(anchor, cadence, moment))


def due_runs(
    anchor: datetime, cadence: Cadence, next_run_at: datetime, now: datetime
) -> list[datetime]:
    """Every run time from `next_run_at` up to and including `now`, oldest first.

    Several are due when the scheduler was down for a while; callers decide how many to catch up.
    """
    _require_utc(now, "now")
    n = first_index_at_or_after(anchor, cadence, next_run_at)
    runs = []
    while (when := occurrence(anchor, cadence, n)) <= now:
        runs.append(when)
        n += 1
    return runs


def utc_now() -> datetime:
    return datetime.now(UTC)
