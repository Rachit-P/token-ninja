"""Where an account's tokens went: redemptions grouped by vendor. Read-only."""

from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from token_ninja_api.conversion import cents_to_tokens
from token_ninja_api.db import get_session
from token_ninja_api.ledger import get_account
from token_ninja_api.models import EntryKind, LedgerEntry, Vendor
from token_ninja_api.schedule import utc_now
from token_ninja_api.schemas import SpendingOut, VendorSpendingOut

router = APIRouter(prefix="/accounts/{account_id}/spending", tags=["accounts"])
SessionDep = Annotated[Session, Depends(get_session)]


@dataclass
class _Total:
    cents: int = 0
    units: Decimal = Decimal(0)
    count: int = 0


@router.get("", response_model=SpendingOut)
def spending(
    account_id: str,
    session: SessionDep,
    days: Annotated[int, Query(ge=1, le=90, description="How far back to look.")] = 30,
) -> SpendingOut:
    """Tokens spent at each vendor in the last `days`, most first. Counts manual and SWP spends."""
    get_account(session, account_id)
    now = utc_now()
    since = now - timedelta(days=days)
    entries = session.execute(
        select(Vendor.id, LedgerEntry.token_cents, LedgerEntry.units)
        .join(Vendor, Vendor.id == LedgerEntry.vendor_id)
        .where(
            LedgerEntry.account_id == account_id,
            LedgerEntry.kind == EntryKind.REDEMPTION,
            LedgerEntry.created_at >= since,
            LedgerEntry.created_at <= now,
        )
    )
    # Added up here, not in SQL: SQLite would sum the decimal units as floats.
    totals: dict[str, _Total] = {}
    for vendor_id, token_cents, units in entries:
        total = totals.setdefault(vendor_id, _Total())
        total.cents -= token_cents
        total.units += units or 0
        total.count += 1

    # Vendors that were switched off since still show, so the total always adds up.
    vendors = session.scalars(select(Vendor).where(Vendor.id.in_(totals)))
    rows = sorted(vendors, key=lambda v: (-totals[v.id].cents, v.name))
    return SpendingOut(
        since=since,
        until=now,
        tokens=cents_to_tokens(sum(t.cents for t in totals.values())),
        vendors=[
            VendorSpendingOut(
                vendor_id=v.id,
                name=v.name,
                unit=v.unit,
                tokens=cents_to_tokens(totals[v.id].cents),
                units=totals[v.id].units,
                count=totals[v.id].count,
            )
            for v in rows
        ],
    )
