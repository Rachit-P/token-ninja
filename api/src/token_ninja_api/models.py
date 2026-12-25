from datetime import UTC, datetime
from decimal import Decimal
from enum import StrEnum
from uuid import uuid4

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    UniqueConstraint,
)
from sqlalchemy.engine import Dialect
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.types import TypeDecorator

from token_ninja_api.db import Base

# Plenty of precision for small-unit currencies and fractional ratios.
Rate = Numeric(precision=20, scale=8)


class Currency(Base):
    """A fiat currency that can be converted into tokens."""

    __tablename__ = "currencies"

    code: Mapped[str] = mapped_column(String(3), primary_key=True)
    name: Mapped[str] = mapped_column(String(64))
    tokens_per_unit: Mapped[Decimal] = mapped_column(Rate)
    active: Mapped[bool] = mapped_column(Boolean, default=True)


class Vendor(Base):
    """A compute vendor where tokens are redeemed.

    Each vendor sets its own price in tokens, the way a credit card's reward points are worth
    different amounts at different airlines or stores.
    """

    __tablename__ = "vendors"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    unit: Mapped[str] = mapped_column(String(64))
    tokens_per_unit: Mapped[Decimal] = mapped_column(Rate)
    active: Mapped[bool] = mapped_column(Boolean, default=True)


def _now() -> datetime:
    return datetime.now(UTC)


class UTCDateTime(TypeDecorator[datetime]):
    """A timestamp that always comes back timezone-aware in UTC.

    Postgres keeps the zone; SQLite drops it, so naive values read back are marked as UTC.
    """

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_result_value(self, value: datetime | None, dialect: Dialect) -> datetime | None:
        if value is not None and value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        return value


class Account(Base):
    """Someone who holds tokens. There is no sign-in yet: the id is an unguessable UUID."""

    __tablename__ = "accounts"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    name: Mapped[str] = mapped_column(String(128))
    # Warn when the balance is below this many token cents. Null: no alert.
    low_balance_cents: Mapped[int | None] = mapped_column(BigInteger)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now)


class EntryKind(StrEnum):
    PURCHASE = "purchase"
    REDEMPTION = "redemption"


class LedgerEntry(Base):
    """One movement of tokens in or out of an account.

    The ledger is append-only: rows are never updated or deleted, and an account's balance is
    the sum of its entries. Tokens are stored as whole hundredths (`token_cents`) so sums are
    exact on every database, including SQLite, which would otherwise add decimals as floats.
    """

    __tablename__ = "ledger_entries"
    __table_args__ = (
        UniqueConstraint("account_id", "idempotency_key", name="uq_ledger_idempotency"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    kind: Mapped[str] = mapped_column(String(16))
    # Positive for tokens in, negative for tokens out.
    token_cents: Mapped[int] = mapped_column(BigInteger)
    tokens_per_unit: Mapped[Decimal] = mapped_column(Rate)
    currency: Mapped[str | None] = mapped_column(ForeignKey("currencies.code"))
    amount: Mapped[Decimal | None] = mapped_column(Rate)
    vendor_id: Mapped[str | None] = mapped_column(ForeignKey("vendors.id"))
    units: Mapped[Decimal | None] = mapped_column(Rate)
    idempotency_key: Mapped[str | None] = mapped_column(String(64))
    # Set when a recurring plan made this entry rather than a person.
    plan_id: Mapped[str | None] = mapped_column(ForeignKey("plans.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now)


class PlanKind(StrEnum):
    # Systematic investment plan: buy tokens with currency on a schedule.
    SIP = "sip"
    # Systematic withdrawal plan: spend tokens at a vendor on a schedule.
    SWP = "swp"


class PlanStatus(StrEnum):
    ACTIVE = "active"
    PAUSED = "paused"
    CANCELLED = "cancelled"


class Plan(Base):
    """A recurring purchase (SIP) or redemption (SWP) that the scheduler posts to the ledger.

    Run times come from `anchor_at` and `cadence` (see schedule.py); `next_run_at` is the earliest
    run not yet handled, indexed so the scheduler can find due plans cheaply.
    """

    __tablename__ = "plans"
    __table_args__ = (Index("ix_plans_due", "status", "next_run_at"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    kind: Mapped[str] = mapped_column(String(8))
    cadence: Mapped[str] = mapped_column(String(16))
    currency: Mapped[str | None] = mapped_column(ForeignKey("currencies.code"))
    amount: Mapped[Decimal | None] = mapped_column(Rate)
    vendor_id: Mapped[str | None] = mapped_column(ForeignKey("vendors.id"))
    tokens: Mapped[Decimal | None] = mapped_column(Rate)
    status: Mapped[str] = mapped_column(String(16), default=PlanStatus.ACTIVE)
    anchor_at: Mapped[datetime] = mapped_column(UTCDateTime)
    next_run_at: Mapped[datetime] = mapped_column(UTCDateTime)
    # Set while the plan is paused; null otherwise. Status changes live in plan_lifecycle.py.
    paused_at: Mapped[datetime | None] = mapped_column(UTCDateTime)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now)


class RunStatus(StrEnum):
    POSTED = "posted"
    SKIPPED = "skipped"


class PlanRun(Base):
    """What happened at one scheduled run time of a plan. At most one row per run time.

    The unique constraint, together with the ledger's idempotency key, is what makes a run happen
    exactly once even if two schedulers race or one crashes and restarts.
    """

    __tablename__ = "plan_runs"
    __table_args__ = (UniqueConstraint("plan_id", "scheduled_for", name="uq_plan_run_time"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    plan_id: Mapped[str] = mapped_column(ForeignKey("plans.id"), index=True)
    scheduled_for: Mapped[datetime] = mapped_column(UTCDateTime)
    status: Mapped[str] = mapped_column(String(16))
    reason: Mapped[str | None] = mapped_column(String(128))
    ledger_entry_id: Mapped[int | None] = mapped_column(ForeignKey("ledger_entries.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now)
