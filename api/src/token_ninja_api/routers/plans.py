"""Recurring plans: SIP (buy tokens on a schedule) and SWP (spend tokens on a schedule).

These endpoints only store the plan. `token-ninja-scheduler` posts each run to the ledger when it
is due; see scheduler.py for its guarantees.
"""

from datetime import UTC, timedelta
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from token_ninja_api.conversion import (
    ConversionError,
    currency_to_tokens,
    tokens_to_cents,
    tokens_to_vendor_units,
)
from token_ninja_api.db import get_session
from token_ninja_api.ledger import active_currency, active_vendor, get_account
from token_ninja_api.models import Plan, PlanKind, PlanRun, PlanStatus, RunStatus
from token_ninja_api.plan_lifecycle import PlanAction, TransitionError, transition
from token_ninja_api.schedule import Cadence, next_run_at_or_after, utc_now
from token_ninja_api.schemas import PlanIn, PlanOut, PlanRunOut, PlanRunPage, PlanUpdate, SkipIn

router = APIRouter(prefix="/accounts/{account_id}/plans", tags=["plans"])
SessionDep = Annotated[Session, Depends(get_session)]

# Keeps one account from filling the scheduler's queue.
MAX_OPEN_PLANS = 20
# A start time this far in the past is treated as "now", to allow for clock differences.
CLOCK_SKEW = timedelta(minutes=1)
# The reason on a run the owner chose to skip. The dashboard leaves these out of the missed runs.
SKIPPED_BY_OWNER = "Skipped by you"


def plan_out(plan: Plan) -> PlanOut:
    return PlanOut(
        id=plan.id,
        account_id=plan.account_id,
        kind=PlanKind(plan.kind),
        cadence=Cadence(plan.cadence),
        currency=plan.currency,
        amount=plan.amount,
        vendor_id=plan.vendor_id,
        tokens=plan.tokens,
        status=PlanStatus(plan.status),
        anchor_at=plan.anchor_at,
        next_run_at=plan.next_run_at if plan.status == PlanStatus.ACTIVE else None,
        paused_at=plan.paused_at,
        created_at=plan.created_at,
    )


def get_plan(session: Session, account_id: str, plan_id: str, *, lock: bool = False) -> Plan:
    plan = session.get(Plan, plan_id, with_for_update=lock)
    if plan is None or plan.account_id != account_id or plan.status == PlanStatus.CANCELLED:
        raise HTTPException(status_code=404, detail="Unknown plan")
    return plan


def check_amount(session: Session, body: PlanIn | Plan) -> None:
    """Rejects a plan whose every run would be skipped because the amount converts to nothing."""
    try:
        if body.kind == PlanKind.SIP:
            assert body.currency is not None and body.amount is not None
            currency = active_currency(session, body.currency)
            if currency_to_tokens(body.amount, currency.tokens_per_unit) == 0:
                raise HTTPException(422, "Amount is too small to buy any tokens")
        else:
            assert body.vendor_id is not None and body.tokens is not None
            vendor = active_vendor(session, body.vendor_id)
            tokens_to_cents(body.tokens)
            if tokens_to_vendor_units(body.tokens, vendor.tokens_per_unit) == Decimal(0):
                raise HTTPException(422, "Too few tokens to buy any compute")
    except ConversionError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("", response_model=PlanOut, status_code=status.HTTP_201_CREATED)
def create_plan(account_id: str, body: PlanIn, session: SessionDep) -> PlanOut:
    """Schedule a recurring purchase (SIP) or redemption (SWP).

    Runs repeat from `start_at` in UTC. Monthly plans keep their day of the month, moving to the
    month's last day when it is shorter (31 January, 28 February, 31 March).
    """
    # Locked so two concurrent creates can't both pass the plan limit below.
    get_account(session, account_id, lock=True)
    check_amount(session, body)
    open_plans = session.scalar(
        select(func.count())
        .select_from(Plan)
        .where(Plan.account_id == account_id, Plan.status != PlanStatus.CANCELLED)
    )
    if (open_plans or 0) >= MAX_OPEN_PLANS:
        raise HTTPException(409, f"An account can have at most {MAX_OPEN_PLANS} plans")

    now = utc_now()
    start = body.start_at or now
    if start < now - CLOCK_SKEW:
        raise HTTPException(422, "start_at can't be in the past")
    # Whole seconds: run times are part of each run's idempotency key.
    anchor = max(start, now).astimezone(now.tzinfo).replace(microsecond=0)
    plan = Plan(
        account_id=account_id,
        kind=body.kind,
        cadence=body.cadence,
        currency=body.currency.upper() if body.currency else None,
        amount=body.amount,
        vendor_id=body.vendor_id,
        tokens=body.tokens,
        status=PlanStatus.ACTIVE,
        anchor_at=anchor,
        next_run_at=anchor,
    )
    session.add(plan)
    session.commit()
    session.refresh(plan)  # read amounts back as stored, so this matches later reads
    return plan_out(plan)


@router.get("", response_model=list[PlanOut])
def list_plans(account_id: str, session: SessionDep) -> list[PlanOut]:
    """The account's active and paused plans, oldest first."""
    get_account(session, account_id)
    plans = session.scalars(
        select(Plan)
        .where(Plan.account_id == account_id, Plan.status != PlanStatus.CANCELLED)
        .order_by(Plan.created_at, Plan.id)
    )
    return [plan_out(p) for p in plans]


@router.get("/{plan_id}", response_model=PlanOut)
def read_plan(account_id: str, plan_id: str, session: SessionDep) -> PlanOut:
    return plan_out(get_plan(session, account_id, plan_id))


def apply(session: Session, plan: Plan, action: PlanAction) -> None:
    """Runs one lifecycle change (see plan_lifecycle.py) without committing it."""
    try:
        transition(plan, action, utc_now())
    except TransitionError as exc:
        session.rollback()
        raise HTTPException(409, str(exc)) from exc


def change_amount(session: Session, plan: Plan, body: PlanUpdate) -> None:
    """Sets what each run buys or spends, without committing it."""
    if plan.kind == PlanKind.SIP:
        if body.tokens is not None:
            raise HTTPException(422, "A SIP takes amount, not tokens")
        plan.amount = body.amount
    else:
        if body.amount is not None:
            raise HTTPException(422, "An SWP takes tokens, not amount")
        plan.tokens = body.tokens
    check_amount(session, plan)


@router.patch("/{plan_id}", response_model=PlanOut)
def update_plan(account_id: str, plan_id: str, body: PlanUpdate, session: SessionDep) -> PlanOut:
    """Pause or resume a plan, or change how much each run buys or spends.

    Nothing posts while a plan is paused. A resumed plan picks up at its next run time from now
    and doesn't make up the runs it missed.

    A new amount applies to every run that hasn't posted yet, including one that is already due.
    The schedule and past runs stay as they are.
    """
    # Locked, so the scheduler posts each run with either the old amount or the new one.
    plan = get_plan(session, account_id, plan_id, lock=True)
    if body.amount is not None or body.tokens is not None:
        change_amount(session, plan, body)
    if body.status is not None:
        paused = body.status == PlanStatus.PAUSED
        apply(session, plan, PlanAction.PAUSE if paused else PlanAction.RESUME)
    session.commit()
    session.refresh(plan)  # read the amount back as stored, so this matches later reads
    return plan_out(plan)


@router.post("/{plan_id}/skip", response_model=PlanOut)
def skip_run(account_id: str, plan_id: str, body: SkipIn, session: SessionDep) -> PlanOut:
    """Skip a plan's next run. The runs after it keep their times.

    `run_at` names the run, so repeating the request can't skip a second one. It is refused if
    that run has already happened or isn't the plan's next one.
    """
    # Locked, so the scheduler either posts this run first or never sees it.
    plan = get_plan(session, account_id, plan_id, lock=True)
    run_at = body.run_at.astimezone(UTC)
    recorded = session.scalars(
        select(PlanRun).where(PlanRun.plan_id == plan.id, PlanRun.scheduled_for == run_at)
    ).first()
    if recorded is not None:
        if recorded.reason == SKIPPED_BY_OWNER:
            return plan_out(plan)
        raise HTTPException(409, "That run has already happened")
    if plan.status != PlanStatus.ACTIVE:
        raise HTTPException(409, "Resume the plan before skipping a run")
    if run_at != plan.next_run_at:
        raise HTTPException(409, "That isn't the plan's next run")
    session.add(
        PlanRun(
            plan_id=plan.id,
            scheduled_for=run_at,
            status=RunStatus.SKIPPED,
            reason=SKIPPED_BY_OWNER,
        )
    )
    plan.next_run_at = next_run_at_or_after(
        plan.anchor_at, Cadence(plan.cadence), run_at + timedelta(microseconds=1)
    )
    session.commit()
    session.refresh(plan)
    return plan_out(plan)


@router.delete("/{plan_id}", status_code=status.HTTP_204_NO_CONTENT)
def cancel_plan(account_id: str, plan_id: str, session: SessionDep) -> Response:
    """Cancel a plan for good. Its past runs and ledger entries are kept."""
    plan = get_plan(session, account_id, plan_id, lock=True)
    apply(session, plan, PlanAction.CANCEL)
    session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{plan_id}/runs", response_model=PlanRunPage)
def list_runs(
    account_id: str,
    plan_id: str,
    session: SessionDep,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    before_id: Annotated[int | None, Query(ge=1)] = None,
) -> PlanRunPage:
    """What happened at each of the plan's run times, newest first."""
    get_plan(session, account_id, plan_id)
    query = select(PlanRun).where(PlanRun.plan_id == plan_id)
    if before_id is not None:
        query = query.where(PlanRun.id < before_id)
    rows = list(session.scalars(query.order_by(PlanRun.id.desc()).limit(limit + 1)))
    page = rows[:limit]
    return PlanRunPage(
        runs=[
            PlanRunOut(
                id=r.id,
                scheduled_for=r.scheduled_for,
                status=RunStatus(r.status),
                reason=r.reason,
                ledger_entry_id=r.ledger_entry_id,
                created_at=r.created_at,
            )
            for r in page
        ],
        next_before_id=page[-1].id if len(rows) > limit else None,
    )
