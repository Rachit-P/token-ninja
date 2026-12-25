"""The spending endpoint: tokens spent at each vendor over a window."""

from datetime import datetime, timedelta

import pytest

from token_ninja_api.models import Vendor
from token_ninja_api.routers import spending as spending_router
from token_ninja_api.scheduler import run_due_plans


@pytest.fixture
def account(client) -> str:
    """An account holding 5000 tokens."""
    account_id = client.post("/v1/accounts", json={"name": "lab"}).json()["id"]
    res = client.post(
        f"/v1/accounts/{account_id}/purchases", json={"currency": "USD", "amount": "50"}
    )
    assert res.status_code == 201, res.text
    return account_id


def spend(client, account, vendor_id, tokens) -> dict:
    res = client.post(
        f"/v1/accounts/{account}/redemptions", json={"vendor_id": vendor_id, "tokens": tokens}
    )
    assert res.status_code == 201, res.text
    return res.json()


def spending(client, account, **params) -> dict:
    res = client.get(f"/v1/accounts/{account}/spending", params=params)
    assert res.status_code == 200, res.text
    return res.json()


def test_buys_are_not_spending(client, account):
    s = spending(client, account)
    assert (s["tokens"], s["vendors"]) == ("0.00", [])
    assert datetime.fromisoformat(s["until"]) - datetime.fromisoformat(s["since"]) == timedelta(
        days=30
    )


def test_unknown_account_and_bad_window(client, account):
    assert client.get("/v1/accounts/nope/spending").status_code == 404
    for days in (0, 91):
        res = client.get(f"/v1/accounts/{account}/spending", params={"days": days})
        assert res.status_code == 422


def test_groups_by_vendor_most_tokens_first(client, account):
    spend(client, account, "render-farm", "100")
    spend(client, account, "gpu-cloud", "500")
    spend(client, account, "render-farm", "20.10")

    s = spending(client, account)
    assert s["tokens"] == "620.10"
    assert [(v["vendor_id"], v["tokens"], v["count"]) for v in s["vendors"]] == [
        ("gpu-cloud", "500.00", 1),
        ("render-farm", "120.10", 2),
    ]
    gpu, render = s["vendors"]
    assert (gpu["name"], gpu["unit"], float(gpu["units"])) == ("GPU Cloud", "GPU-hour", 2)
    assert float(render["units"]) == 30.025


def test_other_accounts_are_left_out(client, account):
    other = client.post("/v1/accounts", json={"name": "other"}).json()["id"]
    spend(client, account, "gpu-cloud", "500")
    assert spending(client, other)["vendors"] == []


def test_only_counts_the_window(client, account, monkeypatch):
    spent_at = datetime.fromisoformat(spend(client, account, "gpu-cloud", "500")["created_at"])
    monkeypatch.setattr(spending_router, "utc_now", lambda: spent_at + timedelta(days=10))
    assert spending(client, account, days=7)["tokens"] == "0.00"
    assert spending(client, account, days=10)["tokens"] == "500.00"


def test_counts_swp_runs(client, factory, account):
    res = client.post(
        f"/v1/accounts/{account}/plans",
        json={"kind": "swp", "cadence": "weekly", "vendor_id": "gpu-cloud", "tokens": "250"},
    )
    anchor = datetime.fromisoformat(res.json()["anchor_at"])
    run_due_plans(factory, anchor + timedelta(seconds=1))
    [gpu] = spending(client, account)["vendors"]
    assert (gpu["tokens"], gpu["count"]) == ("250.00", 1)


def test_a_vendor_switched_off_since_still_shows(client, factory, account):
    spend(client, account, "gpu-cloud", "500")
    with factory() as session:
        session.get(Vendor, "gpu-cloud").active = False
        session.commit()
    s = spending(client, account)
    assert (s["tokens"], [v["name"] for v in s["vendors"]]) == ("500.00", ["GPU Cloud"])
