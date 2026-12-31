from datetime import datetime
from decimal import Decimal
from typing import Annotated, Literal, Self

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, PlainSerializer, model_validator

from token_ninja_api.models import EntryKind, PlanKind, PlanStatus, RunStatus
from token_ninja_api.schedule import Cadence

# Decimals go over the wire as plain fixed-point strings ("100.00", never "1E+2"), so clients
# can show them as-is and never have to parse scientific notation.
FixedDecimal = Annotated[
    Decimal, PlainSerializer(lambda d: format(d, "f"), return_type=str, when_used="json")
]

# Inputs are bounded so every result fits in Decimal's 28-digit precision. Larger values used
# to raise decimal.InvalidOperation and return a 500.
MAX_DIGITS = 20
MAX_DECIMALS = 8
PositiveAmount = Annotated[Decimal, Field(gt=0, max_digits=MAX_DIGITS, decimal_places=MAX_DECIMALS)]
# Tokens stored as whole cents: the ledger's 2 decimals, and small enough for a BIGINT.
TokenAmount = Annotated[Decimal, Field(gt=0, max_digits=17, decimal_places=2)]


class CurrencyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    code: str
    name: str
    tokens_per_unit: FixedDecimal


class VendorOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    unit: str
    tokens_per_unit: FixedDecimal


class PurchaseQuoteIn(BaseModel):
    currency: str = Field(min_length=3, max_length=3, examples=["USD"])
    amount: PositiveAmount = Field(examples=["25.00"])


class PurchaseQuoteOut(BaseModel):
    currency: str
    amount: FixedDecimal
    tokens_per_unit: FixedDecimal
    tokens: FixedDecimal


class RedemptionQuoteIn(BaseModel):
    vendor_id: str = Field(max_length=64, examples=["gpu-cloud"])
    tokens: PositiveAmount = Field(examples=["500"])


class RedemptionQuoteOut(BaseModel):
    vendor_id: str
    tokens: FixedDecimal
    tokens_per_unit: FixedDecimal
    unit: str
    units: FixedDecimal


class AccountIn(BaseModel):
    name: str = Field(min_length=1, max_length=128, examples=["My lab"])


class AccountOut(BaseModel):
    id: str
    name: str
    created_at: datetime
    balance: FixedDecimal
    low_balance_alert: FixedDecimal | None = Field(
        description="Warn when the balance is below this many tokens. Null: no alert."
    )


class AccountUpdate(BaseModel):
    # Required, so an empty body can't be mistaken for turning the alert off.
    low_balance_alert: TokenAmount | None = Field(
        description="Warn when the balance is below this many tokens. Null turns the alert off.",
        examples=["500"],
    )


class PurchaseIn(PurchaseQuoteIn):
    pass


class RedemptionIn(RedemptionQuoteIn):
    pass


class LedgerEntryOut(BaseModel):
    id: int
    kind: EntryKind
    tokens: FixedDecimal = Field(description="Positive when tokens came in, negative when spent.")
    tokens_per_unit: FixedDecimal
    currency: str | None
    amount: FixedDecimal | None
    vendor_id: str | None
    units: FixedDecimal | None
    plan_id: str | None = Field(description="The recurring plan that made this entry, if any.")
    created_at: datetime


class PostedEntryOut(LedgerEntryOut):
    balance: FixedDecimal = Field(description="The account's balance after this entry.")


class LedgerPage(BaseModel):
    entries: list[LedgerEntryOut]
    next_before_id: int | None = Field(
        description="Pass as `before_id` to get the next (older) page. Null on the last page."
    )


class PlanIn(BaseModel):
    """A SIP needs `currency` and `amount`; an SWP needs `vendor_id` and `tokens`."""

    kind: PlanKind
    cadence: Cadence
    currency: str | None = Field(default=None, min_length=3, max_length=3, examples=["USD"])
    amount: PositiveAmount | None = Field(default=None, examples=["10"])
    vendor_id: str | None = Field(default=None, max_length=64, examples=["gpu-cloud"])
    tokens: PositiveAmount | None = Field(default=None, examples=["250"])
    start_at: AwareDatetime | None = Field(
        default=None,
        description="The first run; later runs repeat from it. Defaults to now; not in the past.",
    )

    @model_validator(mode="after")
    def fields_match_kind(self) -> Self:
        if self.kind == PlanKind.SIP:
            if self.currency is None or self.amount is None:
                raise ValueError("a SIP needs currency and amount")
            if self.vendor_id is not None or self.tokens is not None:
                raise ValueError("a SIP takes currency and amount, not vendor_id or tokens")
        else:
            if self.vendor_id is None or self.tokens is None:
                raise ValueError("an SWP needs vendor_id and tokens")
            if self.currency is not None or self.amount is not None:
                raise ValueError("an SWP takes vendor_id and tokens, not currency or amount")
        return self


class PlanUpdate(BaseModel):
    """Send only what should change; anything left out stays as it is."""

    status: Literal[PlanStatus.ACTIVE, PlanStatus.PAUSED] | None = Field(
        default=None,
        description=(
            "Pause a plan, or resume it. A resumed plan doesn't make up paused runs. Asking for "
            "the status the plan already has changes nothing."
        ),
    )
    amount: PositiveAmount | None = Field(
        default=None, description="A SIP's new amount per run, in its currency.", examples=["15"]
    )
    tokens: PositiveAmount | None = Field(
        default=None, description="An SWP's new tokens per run.", examples=["300"]
    )

    @model_validator(mode="after")
    def changes_something(self) -> Self:
        if self.status is None and self.amount is None and self.tokens is None:
            raise ValueError("send status, amount or tokens")
        return self


class SkipIn(BaseModel):
    run_at: AwareDatetime = Field(
        description="The run to skip: the plan's current `next_run_at`.",
        examples=["2027-01-07T09:00:00Z"],
    )


class PlanOut(BaseModel):
    id: str
    account_id: str
    kind: PlanKind
    cadence: Cadence
    currency: str | None
    amount: FixedDecimal | None
    vendor_id: str | None
    tokens: FixedDecimal | None
    status: PlanStatus
    anchor_at: datetime
    next_run_at: datetime | None = Field(description="Null when the plan is paused.")
    paused_at: datetime | None = Field(
        description="When the plan was paused. Null when it is active."
    )
    created_at: datetime


class PlanRunOut(BaseModel):
    id: int
    scheduled_for: datetime
    status: RunStatus
    reason: str | None = Field(description="Why the run was skipped.")
    ledger_entry_id: int | None
    created_at: datetime


class PlanRunPage(BaseModel):
    runs: list[PlanRunOut]
    next_before_id: int | None


class UpcomingRunOut(BaseModel):
    plan_id: str
    kind: PlanKind
    scheduled_for: datetime
    tokens: FixedDecimal = Field(
        description="Tokens the run moves at today's rates: positive buys, negative spends, 0 if "
        "it would be skipped."
    )
    balance_after: FixedDecimal = Field(description="Projected balance right after this run.")
    skip_reason: str | None = Field(description="Why the run is projected to be skipped.")
    overdue: bool = Field(description="The run time has passed and the scheduler hasn't run it.")


class PausedPlanOut(BaseModel):
    plan_id: str
    kind: PlanKind
    paused_at: datetime | None
    missed_runs: int = Field(description="Run times that have passed while the plan was paused.")
    resumes_at: datetime = Field(description="Its first run if it were resumed now.")


class MissedRunOut(BaseModel):
    plan_id: str
    kind: PlanKind
    scheduled_for: datetime
    reason: str | None


class PlanDashboardOut(BaseModel):
    as_of: datetime
    until: datetime
    balance: FixedDecimal = Field(description="The balance now.")
    projected_balance: FixedDecimal = Field(description="The projected balance at `until`.")
    projected_in: FixedDecimal = Field(description="Tokens SIPs are projected to buy.")
    projected_out: FixedDecimal = Field(description="Tokens SWPs are projected to spend.")
    lowest_balance: FixedDecimal = Field(description="The lowest projected balance in the window.")
    lowest_at: datetime | None = Field(description="When it is reached. Null: it is now.")
    low_balance_alert: FixedDecimal | None = Field(
        description="The account's low-balance alert, in tokens. Null: no alert."
    )
    low_balance_at: datetime | None = Field(
        description="When plans first take the balance below the alert. Null: they don't in this "
        "window, there is no alert, or the balance is below it already."
    )
    upcoming: list[UpcomingRunOut]
    upcoming_truncated: bool = Field(
        description="More runs fall in the window than are listed; the totals still count them."
    )
    paused: list[PausedPlanOut]
    missed: list[MissedRunOut] = Field(description="Skipped runs in the last `days`, newest first.")


class VendorSpendingOut(BaseModel):
    vendor_id: str
    name: str
    unit: str
    tokens: FixedDecimal = Field(description="Tokens spent at this vendor, as a positive number.")
    units: FixedDecimal = Field(description="Compute units those tokens bought.")
    count: int = Field(description="How many spends, manual and by SWPs.")


class SpendingOut(BaseModel):
    since: datetime
    until: datetime
    tokens: FixedDecimal = Field(description="Tokens spent at all vendors in the window.")
    vendors: list[VendorSpendingOut] = Field(description="Vendors with a spend, most tokens first.")
