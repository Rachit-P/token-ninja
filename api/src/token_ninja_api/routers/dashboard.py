"""The plan dashboard: upcoming runs, projected balance, and missed or paused instalments.

Read-only. The projection replays the scheduler's rules (see projection.py), so what it shows is
what the scheduler will do if nothing changes: no new buys or spends, and today's prices.
"""

from datetime import timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from token_ninja_api.conversion import cents_to_tokens
from token_ninja_api.db import get_session
from token_ninja_api.ledger import balance_cents, get_account
from token_ninja_api.models import Currency, Plan, PlanKind, PlanRun, PlanStatus, RunStatus, Vendor
from token_ninja_api.projection import PlanSnapshot, first_below, missed_while_paused, project
from token_ninja_api.routers.plans import SKIPPED_BY_OWNER
from token_ninja_api.schedule import Cadence, next_run_at_or_after, utc_now
from token_ninja_api.schemas import (
    MissedRunOut,
    PausedPlanOut,
    PlanDashboardOut,
    UpcomingRunOut,
)
from token_ninja_api.settings import get_settings

router = APIRouter(prefix="/accounts/{account_id}/plan-dashboard", tags=["plans"])
SessionDep = Annotated[Session, Depends(get_session)]

# Enough for a screen; the totals still count every run in the window.
MAX_UPCOMING = 200
MAX_MISSED = 50


def snapshot(plan: Plan) -> PlanSnapshot:
    return PlanSnapshot(
        id=plan.id,
        kind=PlanKind(plan.kind),
        cadence=Cadence(plan.cadence),
        anchor_at=plan.anchor_at,
        next_run_at=plan.next_run_at,
        currency=plan.currency,
        amount=plan.amount,
        vendor_id=plan.vendor_id,
        tokens=plan.tokens,
    )


@router.get("", response_model=PlanDashboardOut)
def plan_dashboard(
    account_id: str,
    session: SessionDep,
    days: Annotated[int, Query(ge=1, le=90, description="How far ahead to project.")] = 30,
) -> PlanDashboardOut:
    """What the account's plans will do in the next `days`, and what they missed recently.

    Upcoming runs and the projected balance assume no other buys or spends and today's prices.
    A withdrawal the balance can't cover at that point is shown as skipped, as the scheduler would.
    """
    alert = get_account(session, account_id).low_balance_cents
    now = utc_now()
    until = now + timedelta(days=days)
    plans = list(
        session.scalars(
            select(Plan)
            .where(Plan.account_id == account_id, Plan.status != PlanStatus.CANCELLED)
            .order_by(Plan.created_at, Plan.id)
        )
    )
    currency_rates = {
        c.code: c.tokens_per_unit for c in session.scalars(select(Currency).where(Currency.active))
    }
    vendor_rates = {
        v.id: v.tokens_per_unit for v in session.scalars(select(Vendor).where(Vendor.active))
    }
    projection = project(
        [snapshot(p) for p in plans if p.status == PlanStatus.ACTIVE],
        balance_cents(session, account_id),
        currency_rates,
        vendor_rates,
        now,
        until,
        get_settings().scheduler_max_catch_up,
    )

    paused = []
    for plan in plans:
        if plan.status != PlanStatus.PAUSED:
            continue
        cadence = Cadence(plan.cadence)
        paused.append(
            PausedPlanOut(
                plan_id=plan.id,
                kind=PlanKind(plan.kind),
                paused_at=plan.paused_at,
                missed_runs=missed_while_paused(plan.anchor_at, cadence, plan.next_run_at, now),
                # Same rule as plan_lifecycle.transition for a resume.
                resumes_at=max(
                    plan.next_run_at, next_run_at_or_after(plan.anchor_at, cadence, now)
                ),
            )
        )

    kinds = {p.id: PlanKind(p.kind) for p in plans}
    skipped = session.scalars(
        select(PlanRun)
        .where(
            PlanRun.plan_id.in_(kinds),
            PlanRun.status == RunStatus.SKIPPED,
            PlanRun.reason.is_distinct_from(SKIPPED_BY_OWNER),
            PlanRun.scheduled_for >= now - timedelta(days=days),
        )
        .order_by(PlanRun.scheduled_for.desc(), PlanRun.id.desc())
        .limit(MAX_MISSED)
    )

    return PlanDashboardOut(
        as_of=now,
        until=until,
        balance=cents_to_tokens(projection.start_cents),
        projected_balance=cents_to_tokens(projection.end_cents),
        projected_in=cents_to_tokens(projection.in_cents),
        projected_out=cents_to_tokens(projection.out_cents),
        lowest_balance=cents_to_tokens(projection.low_cents),
        lowest_at=projection.low_at,
        low_balance_alert=None if alert is None else cents_to_tokens(alert),
        low_balance_at=None if alert is None else first_below(projection, alert),
        upcoming=[
            UpcomingRunOut(
                plan_id=r.plan_id,
                kind=r.kind,
                scheduled_for=r.scheduled_for,
                tokens=cents_to_tokens(r.token_cents),
                balance_after=cents_to_tokens(r.balance_after_cents),
                skip_reason=r.skip_reason,
                overdue=r.overdue,
            )
            for r in projection.runs[:MAX_UPCOMING]
        ],
        upcoming_truncated=len(projection.runs) > MAX_UPCOMING,
        paused=paused,
        missed=[
            MissedRunOut(
                plan_id=r.plan_id,
                kind=kinds[r.plan_id],
                scheduled_for=r.scheduled_for,
                reason=r.reason,
            )
            for r in skipped
        ],
    )
