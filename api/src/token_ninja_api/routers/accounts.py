"""Accounts and their append-only token ledger.

Every purchase or redemption appends one ledger entry; nothing is ever updated or deleted, and
the balance is the sum of the entries. There is no sign-in yet, so an account's UUID is the only
thing that grants access to it. Don't run this on the open internet until auth lands.
"""

from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from token_ninja_api.conversion import (
    cents_to_tokens,
    currency_to_tokens,
    tokens_to_cents,
    tokens_to_vendor_units,
)
from token_ninja_api.db import get_session
from token_ninja_api.models import Account, Currency, EntryKind, LedgerEntry, Vendor
from token_ninja_api.schemas import (
    AccountIn,
    AccountOut,
    LedgerEntryOut,
    LedgerPage,
    PostedEntryOut,
    PurchaseIn,
    RedemptionIn,
)

router = APIRouter(prefix="/accounts", tags=["accounts"])
SessionDep = Annotated[Session, Depends(get_session)]
IdempotencyKey = Annotated[
    str | None,
    Header(
        max_length=64,
        description="Send the same key when retrying a request; it is applied only once.",
    ),
]


def balance_cents(session: Session, account_id: str) -> int:
    total = session.scalar(
        select(func.coalesce(func.sum(LedgerEntry.token_cents), 0)).where(
            LedgerEntry.account_id == account_id
        )
    )
    return int(total or 0)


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
        created_at=entry.created_at,
    )


def posted(session: Session, entry: LedgerEntry) -> PostedEntryOut:
    return PostedEntryOut(
        **entry_out(entry).model_dump(),
        balance=cents_to_tokens(balance_cents(session, entry.account_id)),
    )


def get_account(session: Session, account_id: str, *, lock: bool = False) -> Account:
    # Locking the account row (Postgres; SQLite has one writer anyway) serialises entries per
    # account, so two redemptions can't both pass the balance check and overdraw it.
    account = session.get(Account, account_id, with_for_update=lock)
    if account is None:
        raise HTTPException(status_code=404, detail="Unknown account")
    return account


def find_replay(
    session: Session, account_id: str, key: str | None, kind: EntryKind, token_cents: int
) -> LedgerEntry | None:
    """The entry an earlier request with this idempotency key created, if any."""
    if key is None:
        return None
    entry = session.scalar(
        select(LedgerEntry).where(
            LedgerEntry.account_id == account_id, LedgerEntry.idempotency_key == key
        )
    )
    if entry is not None and (entry.kind != kind or entry.token_cents != token_cents):
        raise HTTPException(
            status_code=409, detail="Idempotency-Key was already used for a different request"
        )
    return entry


def append(session: Session, entry: LedgerEntry, response: Response) -> PostedEntryOut:
    session.add(entry)
    try:
        session.commit()
    except IntegrityError:
        # A concurrent retry with the same idempotency key won the race; return its entry.
        session.rollback()
        replay = find_replay(
            session,
            entry.account_id,
            entry.idempotency_key,
            EntryKind(entry.kind),
            entry.token_cents,
        )
        if replay is None:
            raise
        response.status_code = status.HTTP_200_OK
        return posted(session, replay)
    return posted(session, entry)


@router.post("", response_model=AccountOut, status_code=status.HTTP_201_CREATED)
def create_account(body: AccountIn, session: SessionDep) -> AccountOut:
    account = Account(name=body.name)
    session.add(account)
    session.commit()
    return AccountOut(
        id=account.id, name=account.name, created_at=account.created_at, balance=cents_to_tokens(0)
    )


@router.get("/{account_id}", response_model=AccountOut)
def read_account(account_id: str, session: SessionDep) -> AccountOut:
    account = get_account(session, account_id)
    return AccountOut(
        id=account.id,
        name=account.name,
        created_at=account.created_at,
        balance=cents_to_tokens(balance_cents(session, account.id)),
    )


@router.get("/{account_id}/ledger", response_model=LedgerPage)
def read_ledger(
    account_id: str,
    session: SessionDep,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    before_id: Annotated[int | None, Query(ge=1)] = None,
) -> LedgerPage:
    """The account's entries, newest first."""
    get_account(session, account_id)
    query = select(LedgerEntry).where(LedgerEntry.account_id == account_id)
    if before_id is not None:
        query = query.where(LedgerEntry.id < before_id)
    rows = list(session.scalars(query.order_by(LedgerEntry.id.desc()).limit(limit + 1)))
    page = rows[:limit]
    return LedgerPage(
        entries=[entry_out(e) for e in page],
        next_before_id=page[-1].id if len(rows) > limit else None,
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
    code = body.currency.upper()
    currency = session.get(Currency, code)
    if currency is None or not currency.active:
        raise HTTPException(status_code=404, detail=f"Unknown currency: {code}")
    cents = tokens_to_cents(currency_to_tokens(body.amount, currency.tokens_per_unit))
    if cents == 0:
        raise HTTPException(status_code=422, detail="Amount is too small to buy any tokens")
    replay = find_replay(session, account_id, idempotency_key, EntryKind.PURCHASE, cents)
    if replay is not None:
        response.status_code = status.HTTP_200_OK
        return posted(session, replay)
    entry = LedgerEntry(
        account_id=account_id,
        kind=EntryKind.PURCHASE,
        token_cents=cents,
        tokens_per_unit=currency.tokens_per_unit,
        currency=currency.code,
        amount=body.amount,
        idempotency_key=idempotency_key,
    )
    return append(session, entry, response)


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
    vendor = session.get(Vendor, body.vendor_id)
    if vendor is None or not vendor.active:
        raise HTTPException(status_code=404, detail=f"Unknown vendor: {body.vendor_id}")
    cents = tokens_to_cents(body.tokens)
    replay = find_replay(session, account_id, idempotency_key, EntryKind.REDEMPTION, -cents)
    if replay is not None:
        response.status_code = status.HTTP_200_OK
        return posted(session, replay)
    units = tokens_to_vendor_units(body.tokens, vendor.tokens_per_unit)
    if units == 0:
        raise HTTPException(status_code=422, detail="Too few tokens to buy any compute")
    if balance_cents(session, account_id) < cents:
        raise HTTPException(status_code=409, detail="Insufficient balance")
    entry = LedgerEntry(
        account_id=account_id,
        kind=EntryKind.REDEMPTION,
        token_cents=-cents,
        tokens_per_unit=vendor.tokens_per_unit,
        vendor_id=vendor.id,
        units=units,
        idempotency_key=idempotency_key,
    )
    return append(session, entry, response)
