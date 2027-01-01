"""Accounts and their append-only token ledger.

Every purchase or redemption appends one ledger entry; nothing is ever updated or deleted, and
the balance is the sum of the entries. There is no sign-in yet, so an account's UUID is the only
thing that grants access to it. Don't run this on the open internet until auth lands.
"""

import csv
import io
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Query, Response, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from token_ninja_api.conversion import cents_to_tokens, tokens_to_cents
from token_ninja_api.db import get_session
from token_ninja_api.ledger import (
    Posted,
    balance_cents,
    build_purchase,
    build_redemption,
    commit_or_replay,
    get_account,
    stage,
)
from token_ninja_api.models import Account, EntryKind, LedgerEntry
from token_ninja_api.schemas import (
    AccountIn,
    AccountOut,
    AccountUpdate,
    LedgerEntryOut,
    LedgerPage,
    PostedEntryOut,
    PurchaseIn,
    RedemptionIn,
)

LEDGER_CSV_COLUMNS = [
    "id",
    "created_at",
    "kind",
    "tokens",
    "balance_after",
    "tokens_per_unit",
    "currency",
    "amount",
    "vendor_id",
    "units",
    "plan_id",
]


class CsvResponse(Response):
    media_type = "text/csv"


router = APIRouter(prefix="/accounts", tags=["accounts"])
SessionDep = Annotated[Session, Depends(get_session)]
IdempotencyKey = Annotated[
    str | None,
    Header(
        max_length=64,
        description="Send the same key when retrying a request; it is applied only once.",
    ),
]


def entry_out(entry: LedgerEntry) -> LedgerEntryOut:
    return LedgerEntryOut(
        id=entry.id,
        kind=EntryKind(entry.kind),
        tokens=cents_to_tokens(entry.token_cents),
        tokens_per_unit=entry.tokens_per_unit,
        currency=entry.currency,
        amount=entry.amount,
        vendor_id=entry.vendor_id,
        units=entry.units,
        plan_id=entry.plan_id,
        created_at=entry.created_at,
    )


def account_out(account: Account, balance: int) -> AccountOut:
    alert = account.low_balance_cents
    return AccountOut(
        id=account.id,
        name=account.name,
        created_at=account.created_at,
        balance=cents_to_tokens(balance),
        low_balance_alert=None if alert is None else cents_to_tokens(alert),
    )


def respond(session: Session, posted: Posted, response: Response) -> PostedEntryOut:
    posted = commit_or_replay(session, posted)
    if posted.replayed:
        response.status_code = status.HTTP_200_OK
    entry = posted.entry
    return PostedEntryOut(
        **entry_out(entry).model_dump(),
        balance=cents_to_tokens(balance_cents(session, entry.account_id)),
    )


@router.post("", response_model=AccountOut, status_code=status.HTTP_201_CREATED)
def create_account(body: AccountIn, session: SessionDep) -> AccountOut:
    account = Account(name=body.name)
    session.add(account)
    session.commit()
    return account_out(account, 0)


@router.get("/{account_id}", response_model=AccountOut)
def read_account(account_id: str, session: SessionDep) -> AccountOut:
    account = get_account(session, account_id)
    return account_out(account, balance_cents(session, account.id))


@router.patch("/{account_id}", response_model=AccountOut)
def update_account(account_id: str, body: AccountUpdate, session: SessionDep) -> AccountOut:
    """Set or turn off the low-balance alert."""
    account = get_account(session, account_id)
    alert = body.low_balance_alert
    account.low_balance_cents = None if alert is None else tokens_to_cents(alert)
    session.commit()
    return account_out(account, balance_cents(session, account.id))


@router.get("/{account_id}/ledger", response_model=LedgerPage)
def read_ledger(
    account_id: str,
    session: SessionDep,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    before_id: Annotated[int | None, Query(ge=1)] = None,
    kind: EntryKind | None = None,
) -> LedgerPage:
    """The account's entries, newest first. `kind` keeps only purchases or only redemptions."""
    get_account(session, account_id)
    query = select(LedgerEntry).where(LedgerEntry.account_id == account_id)
    if kind is not None:
        query = query.where(LedgerEntry.kind == kind)
    if before_id is not None:
        query = query.where(LedgerEntry.id < before_id)
    rows = list(session.scalars(query.order_by(LedgerEntry.id.desc()).limit(limit + 1)))
    page = rows[:limit]
    return LedgerPage(
        entries=[entry_out(e) for e in page],
        next_before_id=page[-1].id if len(rows) > limit else None,
    )


@router.get("/{account_id}/ledger.csv", response_class=CsvResponse)
def export_ledger(account_id: str, session: SessionDep) -> CsvResponse:
    """The whole ledger as a CSV download, oldest first, with the balance after each entry."""
    get_account(session, account_id)
    out = io.StringIO()
    writer = csv.DictWriter(out, LEDGER_CSV_COLUMNS)
    writer.writeheader()
    cents = 0
    query = select(LedgerEntry).where(LedgerEntry.account_id == account_id).order_by(LedgerEntry.id)
    for entry in session.scalars(query):
        cents += entry.token_cents
        # JSON mode gives the same plain decimals and timestamps as the ledger endpoint.
        row = entry_out(entry).model_dump(mode="json")
        writer.writerow({**row, "balance_after": format(cents_to_tokens(cents), "f")})
    return CsvResponse(
        out.getvalue(),
        headers={"Content-Disposition": 'attachment; filename="token-ninja-history.csv"'},
    )


@router.post(
    "/{account_id}/purchases",
    response_model=PostedEntryOut,
    status_code=status.HTTP_201_CREATED,
    responses={200: {"description": "Replayed: this Idempotency-Key was already applied."}},
)
def buy_tokens(
    account_id: str,
    body: PurchaseIn,
    session: SessionDep,
    response: Response,
    idempotency_key: IdempotencyKey = None,
) -> PostedEntryOut:
    """Convert currency into tokens and credit them to the account.

    Payment collection is out of scope for now: this records that the money was received.
    """
    get_account(session, account_id, lock=True)
    entry = build_purchase(session, account_id, body.currency, body.amount)
    return respond(session, stage(session, entry, idempotency_key), response)


@router.post(
    "/{account_id}/redemptions",
    response_model=PostedEntryOut,
    status_code=status.HTTP_201_CREATED,
    responses={
        200: {"description": "Replayed: this Idempotency-Key was already applied."},
        409: {"description": "Not enough tokens, or the Idempotency-Key was reused."},
    },
)
def redeem_tokens(
    account_id: str,
    body: RedemptionIn,
    session: SessionDep,
    response: Response,
    idempotency_key: IdempotencyKey = None,
) -> PostedEntryOut:
    """Spend tokens on a vendor's compute and debit them from the account."""
    get_account(session, account_id, lock=True)
    entry = build_redemption(session, account_id, body.vendor_id, body.tokens)
    return respond(session, stage(session, entry, idempotency_key), response)
