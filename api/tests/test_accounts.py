import csv
import io

import pytest


@pytest.fixture
def account(client) -> str:
    res = client.post("/v1/accounts", json={"name": "lab"})
    assert res.status_code == 201
    assert res.json()["balance"] == "0.00"
    return res.json()["id"]


def buy(client, account, amount="25", currency="USD", key=None):
    headers = {"Idempotency-Key": key} if key else {}
    return client.post(
        f"/v1/accounts/{account}/purchases",
        json={"currency": currency, "amount": amount},
        headers=headers,
    )


def redeem(client, account, tokens, vendor="gpu-cloud", key=None):
    headers = {"Idempotency-Key": key} if key else {}
    return client.post(
        f"/v1/accounts/{account}/redemptions",
        json={"vendor_id": vendor, "tokens": tokens},
        headers=headers,
    )


def balance(client, account) -> str:
    return client.get(f"/v1/accounts/{account}").json()["balance"]


def test_buy_then_redeem_moves_the_balance(client, account):
    res = buy(client, account, "25")
    assert res.status_code == 201
    assert res.json()["tokens"] == "2500.00"
    assert res.json()["balance"] == "2500.00"

    res = redeem(client, account, "500")
    assert res.status_code == 201
    body = res.json()
    assert body["kind"] == "redemption"
    assert body["tokens"] == "-500.00"
    assert body["units"] == "2.0000"
    assert body["balance"] == "2000.00"
    assert balance(client, account) == "2000.00"


def test_balance_is_exact_over_many_fractional_entries(client, account):
    for _ in range(10):
        buy(client, account, "0.10", currency="INR")  # 0.12 tokens each
    assert balance(client, account) == "1.20"


def test_cannot_spend_more_than_the_balance(client, account):
    buy(client, account, "1")  # 100 tokens
    res = redeem(client, account, "100.01")
    assert res.status_code == 409
    assert res.json()["detail"] == "Insufficient balance"
    assert redeem(client, account, "100").status_code == 201
    assert balance(client, account) == "0.00"


def test_idempotency_key_applies_a_request_once(client, account):
    first = buy(client, account, "25", key="buy-1")
    again = buy(client, account, "25", key="buy-1")
    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json()["id"] == first.json()["id"]
    assert balance(client, account) == "2500.00"

    spent = redeem(client, account, "500", key="spend-1")
    retried = redeem(client, account, "500", key="spend-1")
    assert (spent.status_code, retried.status_code) == (201, 200)
    assert balance(client, account) == "2000.00"


def test_reusing_an_idempotency_key_for_a_different_request_is_rejected(client, account):
    buy(client, account, "25", key="k")
    assert buy(client, account, "30", key="k").status_code == 409


def test_ledger_lists_newest_first_with_pagination(client, account):
    for amount in ["1", "2", "3"]:
        buy(client, account, amount)
    page = client.get(f"/v1/accounts/{account}/ledger", params={"limit": 2}).json()
    assert [e["amount"] for e in page["entries"]] == ["3.00000000", "2.00000000"]
    rest = client.get(
        f"/v1/accounts/{account}/ledger", params={"limit": 2, "before_id": page["next_before_id"]}
    ).json()
    assert [e["amount"] for e in rest["entries"]] == ["1.00000000"]
    assert rest["next_before_id"] is None


def test_ledger_can_list_only_purchases_or_only_redemptions(client, account):
    for amount in ["1", "2", "3"]:
        buy(client, account, amount)
        redeem(client, account, amount, vendor="render-farm")

    def tokens(**params):
        page = client.get(f"/v1/accounts/{account}/ledger", params=params).json()
        return [e["tokens"] for e in page["entries"]], page["next_before_id"]

    assert tokens(kind="purchase") == (["300.00", "200.00", "100.00"], None)
    # Pages count only the entries asked for, not the ones left out between them.
    spent, cursor = tokens(kind="redemption", limit=2)
    assert spent == ["-3.00", "-2.00"]
    assert tokens(kind="redemption", limit=2, before_id=cursor) == (["-1.00"], None)
    assert client.get(f"/v1/accounts/{account}/ledger?kind=gift").status_code == 422


def test_rejects_amounts_that_round_to_nothing(client, account):
    assert buy(client, account, "0.001", currency="INR").status_code == 422
    buy(client, account, "1")
    assert redeem(client, account, "0.01").status_code == 422  # 0.00004 GPU-hours
    assert redeem(client, account, "1.001", vendor="render-farm").status_code == 422
    assert balance(client, account) == "100.00"


def test_unknown_account_currency_and_vendor(client, account):
    assert client.get("/v1/accounts/nope").status_code == 404
    assert client.get("/v1/accounts/nope/ledger").status_code == 404
    assert buy(client, "nope").status_code == 404
    assert buy(client, account, currency="XYZ").status_code == 404
    assert redeem(client, account, "1", vendor="nope").status_code == 404


def test_timestamps_are_utc_on_read(client, account):
    created = client.get(f"/v1/accounts/{account}").json()["created_at"]
    assert created.endswith("Z") or created.endswith("+00:00")


def test_ledger_csv_lists_every_entry_with_a_running_balance(client, account):
    for _ in range(60):  # more than one page of the JSON ledger
        buy(client, account, "0.10", currency="INR")  # 0.12 tokens each
    redeem(client, account, "5", vendor="render-farm")

    res = client.get(f"/v1/accounts/{account}/ledger.csv")
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/csv")
    assert 'filename="token-ninja-history.csv"' in res.headers["content-disposition"]

    rows = list(csv.DictReader(io.StringIO(res.text)))
    assert len(rows) == 61
    assert (rows[0]["kind"], rows[0]["currency"], rows[0]["balance_after"]) == (
        "purchase",
        "INR",
        "0.12",
    )
    assert (rows[0]["vendor_id"], rows[0]["units"]) == ("", "")
    assert (rows[-1]["kind"], rows[-1]["vendor_id"], rows[-1]["tokens"]) == (
        "redemption",
        "render-farm",
        "-5.00",
    )
    assert rows[-1]["balance_after"] == balance(client, account) == "2.20"

    # Every shared column matches the JSON ledger, value for value.
    newest = client.get(f"/v1/accounts/{account}/ledger?limit=1").json()["entries"][0]
    assert {k: rows[-1][k] for k in newest} == {
        k: "" if v is None else str(v) for k, v in newest.items()
    }


def test_ledger_csv_of_an_empty_account_is_just_the_header(client, account):
    res = client.get(f"/v1/accounts/{account}/ledger.csv")
    assert res.text.splitlines() == [
        "id,created_at,kind,tokens,balance_after,tokens_per_unit,currency,amount,vendor_id,units,plan_id"
    ]


def test_ledger_csv_of_an_unknown_account_is_404(client):
    assert client.get("/v1/accounts/nope/ledger.csv").status_code == 404


def set_alert(client, account, value):
    return client.patch(f"/v1/accounts/{account}", json={"low_balance_alert": value})


def test_low_balance_alert_can_be_set_changed_and_turned_off(client, account):
    assert client.get(f"/v1/accounts/{account}").json()["low_balance_alert"] is None
    buy(client, account, "25")

    res = set_alert(client, account, "500.5")
    assert res.status_code == 200
    assert res.json()["low_balance_alert"] == "500.50"
    assert res.json()["balance"] == "2500.00"
    assert client.get(f"/v1/accounts/{account}").json()["low_balance_alert"] == "500.50"

    assert set_alert(client, account, "10").json()["low_balance_alert"] == "10.00"
    assert set_alert(client, account, None).json()["low_balance_alert"] is None


@pytest.mark.parametrize("value", ["0", "-1", "1.001", "1" + "0" * 17, "lots"])
def test_a_bad_low_balance_alert_is_rejected_and_changes_nothing(client, account, value):
    set_alert(client, account, "500")
    assert set_alert(client, account, value).status_code == 422
    assert client.get(f"/v1/accounts/{account}").json()["low_balance_alert"] == "500.00"


def test_low_balance_alert_needs_a_known_account_and_an_explicit_value(client, account):
    assert set_alert(client, "nope", "5").status_code == 404
    assert client.patch(f"/v1/accounts/{account}", json={}).status_code == 422
