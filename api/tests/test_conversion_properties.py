"""Property-based tests: invariants that must hold for every input, not just hand-picked ones."""

from decimal import Decimal

from hypothesis import given
from hypothesis import strategies as st

from token_ninja_api.conversion import (
    TOKEN_QUANTUM,
    UNIT_QUANTUM,
    currency_to_tokens,
    tokens_to_vendor_units,
)

# The same bounds the API accepts: up to 20 digits, at most 8 of them after the point.
amounts = st.decimals(
    min_value=Decimal("0.00000001"),
    max_value=Decimal("999999999999.99999999"),
    places=8,
    allow_nan=False,
    allow_infinity=False,
)
rates = st.decimals(
    min_value=Decimal("0.00000001"),
    max_value=Decimal("999999999999.99999999"),
    places=8,
    allow_nan=False,
    allow_infinity=False,
)


@given(amount=amounts, rate=rates)
def test_purchase_never_over_issues(amount: Decimal, rate: Decimal) -> None:
    tokens = currency_to_tokens(amount, rate)
    exact = amount * rate
    # Rounded down, and by less than one quantum.
    assert tokens <= exact
    assert exact - tokens < TOKEN_QUANTUM


@given(tokens=amounts, rate=rates)
def test_redemption_never_over_redeems(tokens: Decimal, rate: Decimal) -> None:
    units = tokens_to_vendor_units(tokens, rate)
    # Paying for the returned units never costs more tokens than were offered.
    assert units * rate <= tokens
    assert tokens / rate - units < UNIT_QUANTUM


@given(a=amounts, b=amounts, rate=rates)
def test_more_money_never_buys_fewer_tokens(a: Decimal, b: Decimal, rate: Decimal) -> None:
    low, high = sorted((a, b))
    assert currency_to_tokens(low, rate) <= currency_to_tokens(high, rate)


@given(amount=amounts, rate=rates)
def test_results_are_on_the_quantum_grid(amount: Decimal, rate: Decimal) -> None:
    assert currency_to_tokens(amount, rate).as_tuple().exponent == -2
    assert tokens_to_vendor_units(amount, rate).as_tuple().exponent == -4
