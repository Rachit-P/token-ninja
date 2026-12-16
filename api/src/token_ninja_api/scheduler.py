"""Runs recurring plans that are due: posts their purchases and redemptions to the ledger.

    uv run token-ninja-scheduler            # every 60 seconds until stopped
    uv run token-ninja-scheduler --once     # one pass, e.g. from cron

Guarantees:

* **Exactly once.** Each run time of a plan is posted at most once. Every run's ledger entry has
  the idempotency key ``plan:<plan id>:<run time>``, and ``plan_runs`` has one unique row per run
  time, written in the same transaction as the entry. A crash rolls back both; a restart redoes
  the run cleanly.
* **Safe to run several copies.** On Postgres each plan is claimed with ``FOR UPDATE SKIP
  LOCKED``, so parallel schedulers split the due plans instead of fighting over them. SQLite has a
  single writer anyway.
* **Catch-up after downtime.** If the scheduler was off, the most recent ``max_catch_up`` missed
  runs of each plan are posted late and older ones are recorded as skipped, so a week offline
  doesn't suddenly buy seven days of tokens at once.
* **Skipped, not stuck.** A run that can't post (not enough tokens for a withdrawal, a vendor that
  was removed) is recorded as skipped with the reason, and the plan moves on to its next run. A run
  time that already has a record (say, after a pause and resume across clocks that disagree) is
  stepped over instead of failing the plan's transaction on every pass.
* **One bad plan doesn't stop the rest.** An unexpected error in one plan is logged and that plan
  is retried next pass; the other due plans still run, and the loop keeps going.
"""

import argparse
import logging
import time
from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session, sessionmaker

from token_ninja_api.conversion import ConversionError
from token_ninja_api.db import get_session_factory
from token_ninja_api.ledger import (
    LedgerError,
    build_purchase,
    build_redemption,
    get_account,
    stage,
)
from token_ninja_api.models import Plan, PlanKind, PlanRun, PlanStatus, RunStatus
from token_ninja_api.schedule import Cadence, due_runs, next_run_at_or_after, utc_now
from token_ninja_api.settings import get_settings

log = logging.getLogger("token_ninja_api.scheduler")

MISSED = "Missed while the scheduler was not running"


@dataclass
class PassSummary:
    plans: int = 0
    posted: int = 0
    skipped: int = 0
    # Plans that hit an unexpected error; they are tried again on the next pass.
    failed: int = 0


def run_key(plan_id: str, when: datetime) -> str:
    """The ledger idempotency key for one run of a plan. At most 58 characters."""
    return f"plan:{plan_id}:{when:%Y%m%dT%H%M%SZ}"


def _post_run(session: Session, plan: Plan, when: datetime) -> PlanRun:
    try:
        if plan.kind == PlanKind.SIP:
            assert plan.currency is not None and plan.amount is not None
            entry = build_purchase(session, plan.account_id, plan.currency, plan.amount, plan.id)
        else:
            assert plan.vendor_id is not None and plan.tokens is not None
            entry = build_redemption(session, plan.account_id, plan.vendor_id, plan.tokens, plan.id)
        posted = stage(session, entry, run_key(plan.id, when))
    except (LedgerError, ConversionError) as exc:
        return PlanRun(
            plan_id=plan.id, scheduled_for=when, status=RunStatus.SKIPPED, reason=str(exc)
        )
    session.flush()  # assigns the entry's id
    return PlanRun(
        plan_id=plan.id,
        scheduled_for=when,
        status=RunStatus.POSTED,
        ledger_entry_id=posted.entry.id,
    )


def run_plan(session: Session, plan_id: str, now: datetime, max_catch_up: int) -> list[PlanRun]:
    """Handles every due run of one plan in a single transaction. Returns the runs recorded.

    Returns an empty list if the plan isn't due any more or another scheduler holds it.
    """
    query = select(Plan).where(Plan.id == plan_id).with_for_update(skip_locked=True)
    plan = session.scalars(query).first()
    if plan is None or plan.status != PlanStatus.ACTIVE or plan.next_run_at > now:
        session.rollback()
        return []
    # Same lock the API takes, so a scheduled withdrawal and a manual one can't both overdraw.
    get_account(session, plan.account_id, lock=True)

    cadence = Cadence(plan.cadence)
    times = due_runs(plan.anchor_at, cadence, plan.next_run_at, now)
    if times:
        # A run time that was already recorded must not be inserted again: the unique constraint
        # would fail the whole transaction, leave next_run_at where it is, and wedge the plan.
        recorded = set(
            session.scalars(
                select(PlanRun.scheduled_for).where(
                    PlanRun.plan_id == plan.id, PlanRun.scheduled_for >= times[0]
                )
            )
        )
        times = [t for t in times if t not in recorded]
    first_attempted = max(0, len(times) - max_catch_up)
    runs: list[PlanRun] = []
    for i, when in enumerate(times):
        if i < first_attempted:
            run = PlanRun(
                plan_id=plan.id, scheduled_for=when, status=RunStatus.SKIPPED, reason=MISSED
            )
        else:
            run = _post_run(session, plan, when)
        session.add(run)
        runs.append(run)
    plan.next_run_at = next_run_at_or_after(
        plan.anchor_at, cadence, now + timedelta(microseconds=1)
    )
    try:
        session.commit()
    except (IntegrityError, OperationalError):
        # Another scheduler recorded these runs first (only possible without row locks, i.e.
        # SQLite with several processes). Its transaction stands; ours is dropped whole.
        session.rollback()
        log.info("plan %s was run by another scheduler", plan_id)
        return []
    return runs


def run_due_plans(
    factory: sessionmaker[Session],
    now: datetime | None = None,
    *,
    max_catch_up: int | None = None,
    batch_size: int = 100,
) -> PassSummary:
    """One pass over every plan due at `now`. Each plan gets its own transaction."""
    now = now or utc_now()
    catch_up = get_settings().scheduler_max_catch_up if max_catch_up is None else max_catch_up
    summary = PassSummary()
    seen: set[str] = set()
    while True:
        with factory() as session:
            due = select(Plan.id).where(Plan.status == PlanStatus.ACTIVE, Plan.next_run_at <= now)
            if seen:
                due = due.where(Plan.id.not_in(seen))
            ids = list(session.scalars(due.order_by(Plan.next_run_at).limit(batch_size)))
        if not ids:
            return summary
        for plan_id in ids:
            seen.add(plan_id)
            try:
                with factory() as session:
                    runs = run_plan(session, plan_id, now, catch_up)
            except Exception:
                # Leaving the `with` block rolled the plan's transaction back. Without this, one
                # broken plan (always first, as the most overdue) would stop every plan after it.
                log.exception("plan %s failed; it will be retried on the next pass", plan_id)
                summary.failed += 1
                continue
            if runs:
                summary.plans += 1
                summary.posted += sum(r.status == RunStatus.POSTED for r in runs)
                summary.skipped += sum(r.status == RunStatus.SKIPPED for r in runs)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--once", action="store_true", help="run one pass and exit")
    parser.add_argument(
        "--interval",
        type=float,
        default=get_settings().scheduler_interval_seconds,
        help="seconds between passes (default: %(default)s)",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    factory = get_session_factory()
    while True:
        try:
            summary = run_due_plans(factory)
        except Exception:
            # E.g. the database is briefly unreachable. Keep the daemon alive and try again.
            if args.once:
                raise
            log.exception("scheduler pass failed; retrying in %s seconds", args.interval)
        else:
            if summary.plans or summary.failed:
                log.info(
                    "ran %d plan(s): %d posted, %d skipped, %d failed",
                    summary.plans,
                    summary.posted,
                    summary.skipped,
                    summary.failed,
                )
            if args.once:
                if summary.failed:
                    raise SystemExit(1)
                return
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
