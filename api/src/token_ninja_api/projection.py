"""What an account's recurring plans will do next: a dry run of the scheduler, with no database.

The dashboard asks "if nothing else changes, what runs between now and `until`, and what will my
balance be?". This module answers by replaying the scheduler's rules on plain values:

* Runs are taken in time order across all plans, so a SIP that buys before an SWP spends funds it.
* An overdue run (the scheduler hasn't reached it yet) posts as soon as the scheduler runs, but only
  the most recent ``max_catch_up`` of a plan's overdue runs do; older ones are skipped, exactly as
  scheduler.py does after downtime.
* A withdrawal that the balance at that moment can't cover is projected as skipped, as is a run
  whose currency or vendor is gone or whose amount converts to nothing.
* Prices are today's. A vendor or currency that changes its rate changes the real outcome.

Everything is in whole token cents, like the ledger, so the projected balance is exact.
"""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal

from token_ninja_api.conversion import (
    ConversionError,
    currency_to_tokens,
    tokens_to_cents,
    tokens_to_vendor_units,
)
from token_ninja_api.models import PlanKind
from token_ninja_api.schedule import Cadence, due_runs, first_index_at_or_after, occurrence

INSUFFICIENT = "Not enough tokens at that point"
MISSED = "Overdue beyond the scheduler's catch-up limit"


@dataclass(frozen=True)
class PlanSnapshot:
    """The parts of an active plan that decide its runs."""

    id: str
    kind: PlanKind
    cadence: Cadence
    anchor_at: datetime
    next_run_at: datetime
    currency: str | None = None
    amount: Decimal | None = None
    vendor_id: str | None = None
    tokens: Decimal | None = None


@dataclass(frozen=True)
class ProjectedRun:
    plan_id: str
    kind: PlanKind
    scheduled_for: datetime
    # Signed: positive for a purchase, negative for a withdrawal, 0 when skipped.
    token_cents: int
    balance_after_cents: int
    # Why the run won't post, or None if it will.
    skip_reason: str | None
    # True when the run time has already passed and is waiting for the scheduler.
    overdue: bool


@dataclass(frozen=True)
class Projection:
    runs: list[ProjectedRun]
    start_cents: int
    end_cents: int
    in_cents: int
    out_cents: int
    # The lowest balance at any point in the window, and when it is reached (None: right now).
    low_cents: int
    low_at: datetime | None


def _run_cents(
    plan: PlanSnapshot, currency_rates: Mapping[str, Decimal], vendor_rates: Mapping[str, Decimal]
) -> tuple[int, str | None]:
    """Tokens one run moves, signed, or a reason it can't post at any balance."""
    try:
        if plan.kind == PlanKind.SIP:
            rate = currency_rates.get(plan.currency or "")
            if rate is None or plan.amount is None:
                return 0, f"Unknown currency: {plan.currency}"
            cents = tokens_to_cents(currency_to_tokens(plan.amount, rate))
            if cents == 0:
                return 0, "Amount is too small to buy any tokens"
            return cents, None
        vendor_rate = vendor_rates.get(plan.vendor_id or "")
        if vendor_rate is None or plan.tokens is None:
            return 0, f"Unknown vendor: {plan.vendor_id}"
        if tokens_to_vendor_units(plan.tokens, vendor_rate) == 0:
            return 0, "Too few tokens to buy any compute"
        return -tokens_to_cents(plan.tokens), None
    except ConversionError as exc:
        return 0, str(exc)


def _plan_times(
    plan: PlanSnapshot, now: datetime, until: datetime, max_catch_up: int
) -> list[tuple[datetime, bool]]:
    """(run time, posts if funded) for every run of `plan` from its next run up to `until`."""
    overdue = due_runs(plan.anchor_at, plan.cadence, plan.next_run_at, now)
    first_attempted = max(0, len(overdue) - max_catch_up)
    times = [(when, i >= first_attempted) for i, when in enumerate(overdue)]
    n = first_index_at_or_after(plan.anchor_at, plan.cadence, max(plan.next_run_at, now))
    if overdue:
        n = max(n, first_index_at_or_after(plan.anchor_at, plan.cadence, overdue[-1]) + 1)
    while (when := occurrence(plan.anchor_at, plan.cadence, n)) <= until:
        times.append((when, True))
        n += 1
    return times


def project(
    plans: Iterable[PlanSnapshot],
    balance_cents: int,
    currency_rates: Mapping[str, Decimal],
    vendor_rates: Mapping[str, Decimal],
    now: datetime,
    until: datetime,
    max_catch_up: int,
) -> Projection:
    """Every run of the active `plans` up to `until`, oldest first, with the balance after each.

    Runs at the same moment keep the order `plans` came in (oldest plan first).
    """
    if until < now:
        raise ValueError("until must not be before now")
    pending: list[tuple[datetime, int, PlanSnapshot, bool]] = []
    for order, plan in enumerate(plans):
        for when, attempted in _plan_times(plan, now, until, max_catch_up):
            pending.append((when, order, plan, attempted))
    pending.sort(key=lambda item: (item[0], item[1]))

    balance = balance_cents
    low, low_at = balance, None
    in_cents = out_cents = 0
    runs: list[ProjectedRun] = []
    for when, _, plan, attempted in pending:
        cents, reason = _run_cents(plan, currency_rates, vendor_rates)
        if not attempted:
            cents, reason = 0, MISSED
        elif cents < 0 and balance < -cents:
            cents, reason = 0, INSUFFICIENT
        balance += cents
        if cents > 0:
            in_cents += cents
        else:
            out_cents -= cents
        if balance < low:
            low, low_at = balance, when
        runs.append(
            ProjectedRun(
                plan_id=plan.id,
                kind=plan.kind,
                scheduled_for=when,
                token_cents=cents,
                balance_after_cents=balance,
                skip_reason=reason,
                overdue=when <= now,
            )
        )
    return Projection(
        runs=runs,
        start_cents=balance_cents,
        end_cents=balance,
        in_cents=in_cents,
        out_cents=out_cents,
        low_cents=low,
        low_at=low_at,
    )


def first_below(projection: Projection, threshold_cents: int) -> datetime | None:
    """When a run first takes the balance below the threshold. None if it never does, or if the
    balance starts below it: there is no moment ahead to warn about."""
    if projection.start_cents < threshold_cents:
        return None
    return next(
        (r.scheduled_for for r in projection.runs if r.balance_after_cents < threshold_cents), None
    )


def missed_while_paused(
    anchor_at: datetime, cadence: Cadence, next_run_at: datetime, now: datetime
) -> int:
    """How many run times a paused plan has let pass without posting, up to `now`."""
    return len(due_runs(anchor_at, cadence, next_run_at, now))
