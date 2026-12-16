"""Posting purchases and redemptions to the append-only ledger.

Shared by the HTTP endpoints and the plan scheduler, so a scheduled buy follows exactly the same
rules as one made by hand: the same rounding, overdraft check and idempotency.

Errors are `LedgerError`s that carry an HTTP status; the API turns them into responses and the
scheduler records them as skipped runs.
"""

from dataclasses import dataclass
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from token_ninja_api.conversion import currency_to_tokens, tokens_to_cents, tokens_to_vendor_units
from token_ninja_api.models import Account, Currency, EntryKind, LedgerEntry, Vendor


class LedgerError(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class UnknownAccount(LedgerError):
    def __init__(self) -> None:
        super().__init__(404, "Unknown account")


class UnknownCurrency(LedgerError):
    def __init__(self, code: str) -> None:
        super().__init__(404, f"Unknown currency: {code}")


class UnknownVendor(LedgerError):
    def __init__(self, vendor_id: str) -> None:
        super().__init__(404, f"Unknown vendor: {vendor_id}")


class AmountTooSmall(LedgerError):
    def __init__(self, detail: str) -> None:
        super().__init__(422, detail)


class InsufficientBalance(LedgerError):
    def __init__(self) -> None:
        super().__init__(409, "Insufficient balance")


class IdempotencyConflict(LedgerError):
    def __init__(self) -> None:
        super().__init__(409, "Idempotency-Key was already used for a different request")


@dataclass(frozen=True)
class Posted:
    entry: LedgerEntry
    # True when an earlier request with the same idempotency key already created the entry.
    replayed: bool


def balance_cents(session: Session, account_id: str) -> int:
    total = session.scalar(
        select(func.coalesce(func.sum(LedgerEntry.token_cents), 0)).where(
            LedgerEntry.account_id == account_id
        )
    )
    return int(total or 0)


def get_account(session: Session, account_id: str, *, lock: bool = False) -> Account:
    # Locking the account row (Postgres; SQLite has one writer anyway) serialises entries per
    # account, so two redemptions can't both pass the balance check and overdraw it.
    account = session.get(Account, account_id, with_for_update=lock)
    if account is None:
        raise UnknownAccount()
    return account


def active_currency(session: Session, code: str) -> Currency:
    currency = session.get(Currency, code.upper())
    if currency is None or not currency.active:
        raise UnknownCurrency(code.upper())
    return currency


def active_vendor(session: Session, vendor_id: str) -> Vendor:
    vendor = session.get(Vendor, vendor_id)
    if vendor is None or not vendor.active:
        raise UnknownVendor(vendor_id)
    return vendor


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
        raise IdempotencyConflict()
    return entry


def build_purchase(
    session: Session, account_id: str, code: str, amount: Decimal, plan_id: str | None = None
) -> LedgerEntry:
    """A purchase entry, not yet added to the session."""
    currency = active_currency(session, code)
    cents = tokens_to_cents(currency_to_tokens(amount, currency.tokens_per_unit))
    if cents == 0:
        raise AmountTooSmall("Amount is too small to buy any tokens")
    return LedgerEntry(
        account_id=account_id,
        kind=EntryKind.PURCHASE,
        token_cents=cents,
        tokens_per_unit=currency.tokens_per_unit,
        currency=currency.code,
        amount=amount,
        plan_id=plan_id,
    )


def build_redemption(
    session: Session, account_id: str, vendor_id: str, tokens: Decimal, plan_id: str | None = None
) -> LedgerEntry:
    """A redemption entry, not yet added to the session. Checks the rate, not the balance."""
    vendor = active_vendor(session, vendor_id)
    cents = tokens_to_cents(tokens)
    units = tokens_to_vendor_units(tokens, vendor.tokens_per_unit)
    if units == 0:
        raise AmountTooSmall("Too few tokens to buy any compute")
    return LedgerEntry(
        account_id=account_id,
        kind=EntryKind.REDEMPTION,
        token_cents=-cents,
        tokens_per_unit=vendor.tokens_per_unit,
        vendor_id=vendor.id,
        units=units,
        plan_id=plan_id,
    )


def stage(session: Session, entry: LedgerEntry, key: str | None) -> Posted:
    """Adds `entry` to the session unless `key` was already used, checking the balance for spends.

    The caller holds the account lock and commits. Nothing is committed here, so the scheduler can
    post a run and record it in one transaction.
    """
    replay = find_replay(session, entry.account_id, key, EntryKind(entry.kind), entry.token_cents)
    if replay is not None:
        return Posted(replay, replayed=True)
    if entry.token_cents < 0 and balance_cents(session, entry.account_id) < -entry.token_cents:
        raise InsufficientBalance()
    entry.idempotency_key = key
    session.add(entry)
    return Posted(entry, replayed=False)


def commit_or_replay(session: Session, posted: Posted) -> Posted:
    """Commits a staged entry. If a concurrent retry with the same key won, returns its entry."""
    entry = posted.entry
    try:
        session.commit()
    except IntegrityError:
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
        return Posted(replay, replayed=True)
    return posted
