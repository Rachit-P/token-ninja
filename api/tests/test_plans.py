"""The plan endpoints: create, list, pause, resume and cancel SIP and SWP plans."""

from datetime import UTC, datetime, timedelta

import pytest


@pytest.fixture
def account(client) -> str:
    return client.post("/v1/accounts", json={"name": "lab"}).json()["id"]


def sip(**overrides):
    return {"kind": "sip", "cadence": "weekly", "currency": "usd", "amount": "10", **overrides}


def swp(**overrides):
    return {
        "kind": "swp",
        "cadence": "daily",
        "vendor_id": "gpu-cloud",
        "tokens": "250",
        **overrides,
    }


def test_create_and_list_a_sip(client, account):
    res = client.post(f"/v1/accounts/{account}/plans", json=sip())
    assert res.status_code == 201
    plan = res.json()
    assert plan["kind"] == "sip"
    assert plan["currency"] == "USD"
    assert plan["amount"] == "10.00000000"
    assert plan["status"] == "active"
    assert plan["next_run_at"] == plan["anchor_at"]

    listed = client.get(f"/v1/accounts/{account}/plans").json()
    assert [p["id"] for p in listed] == [plan["id"]]
    assert client.get(f"/v1/accounts/{account}/plans/{plan['id']}").json() == plan


def test_start_at_sets_the_first_run_in_utc(client, account):
    start = (datetime.now(UTC) + timedelta(days=2)).replace(microsecond=0)
    local = start.astimezone().isoformat()  # any offset is accepted
    plan = client.post(f"/v1/accounts/{account}/plans", json=swp(start_at=local)).json()
    assert datetime.fromisoformat(plan["anchor_at"]) == start


@pytest.mark.parametrize(
    "body, message",
    [
        (sip(currency=None), "a SIP needs currency and amount"),
        (sip(vendor_id="gpu-cloud"), "a SIP takes currency and amount"),
        (swp(tokens=None), "an SWP needs vendor_id and tokens"),
        (swp(amount="5"), "an SWP takes vendor_id and tokens"),
    ],
)
def test_fields_must_match_the_kind(client, account, body, message):
    res = client.post(f"/v1/accounts/{account}/plans", json=body)
    assert res.status_code == 422
    assert message in res.json()["detail"][0]["msg"]


@pytest.mark.parametrize(
    "body, status, detail",
    [
        (sip(currency="XYZ"), 404, "Unknown currency: XYZ"),
        (swp(vendor_id="nope"), 404, "Unknown vendor: nope"),
        (sip(currency="INR", amount="0.001"), 422, "Amount is too small to buy any tokens"),
        (swp(tokens="0.01"), 422, "Too few tokens to buy any compute"),
        (swp(tokens="1.001"), 422, "tokens can have at most 2 decimal places"),
        (sip(start_at="2020-01-01T00:00:00Z"), 422, "start_at can't be in the past"),
        (sip(cadence="hourly"), 422, None),
        (sip(start_at="2030-01-01T00:00:00"), 422, None),  # no timezone
    ],
)
def test_rejects_plans_that_could_never_run(client, account, body, status, detail):
    res = client.post(f"/v1/accounts/{account}/plans", json=body)
    assert res.status_code == status
    if detail:
        assert res.json()["detail"] == detail


def test_unknown_account_or_plan_is_404(client, account):
    assert client.post("/v1/accounts/nope/plans", json=sip()).status_code == 404
    assert client.get("/v1/accounts/nope/plans").status_code == 404
    assert client.get(f"/v1/accounts/{account}/plans/nope").status_code == 404
    # Another account's plan is invisible, not forbidden.
    other = client.post("/v1/accounts", json={"name": "other"}).json()["id"]
    plan = client.post(f"/v1/accounts/{other}/plans", json=sip()).json()
    assert client.get(f"/v1/accounts/{account}/plans/{plan['id']}").status_code == 404


def test_pause_and_resume(client, account):
    plan = client.post(f"/v1/accounts/{account}/plans", json=swp()).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"

    paused = client.patch(url, json={"status": "paused"}).json()
    assert paused["status"] == "paused"
    assert paused["next_run_at"] is None
    assert paused["paused_at"] is not None

    resumed = client.patch(url, json={"status": "active"}).json()
    assert resumed["status"] == "active"
    assert resumed["paused_at"] is None
    assert datetime.fromisoformat(resumed["next_run_at"]) >= datetime.fromisoformat(
        plan["next_run_at"]
    )
    assert client.patch(url, json={"status": "cancelled"}).status_code == 422


def test_cancel_hides_the_plan(client, account):
    plan = client.post(f"/v1/accounts/{account}/plans", json=sip()).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    assert client.delete(url).status_code == 204
    assert client.get(url).status_code == 404
    assert client.get(f"/v1/accounts/{account}/plans").json() == []
    assert client.delete(url).status_code == 404


def test_an_account_has_at_most_20_open_plans(client, account):
    for _ in range(20):
        assert client.post(f"/v1/accounts/{account}/plans", json=sip()).status_code == 201
    res = client.post(f"/v1/accounts/{account}/plans", json=sip())
    assert res.status_code == 409
    # Cancelling one frees a slot.
    first = client.get(f"/v1/accounts/{account}/plans").json()[0]["id"]
    client.delete(f"/v1/accounts/{account}/plans/{first}")
    assert client.post(f"/v1/accounts/{account}/plans", json=sip()).status_code == 201


def test_pause_and_resume_are_safe_to_repeat(client, account):
    """A retried request must not move the pause date or the next run."""
    plan = client.post(f"/v1/accounts/{account}/plans", json=sip()).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"

    again = client.patch(url, json={"status": "active"}).json()
    assert again["next_run_at"] == plan["next_run_at"]

    first = client.patch(url, json={"status": "paused"}).json()
    second = client.patch(url, json={"status": "paused"}).json()
    assert second["paused_at"] == first["paused_at"]


def test_a_cancelled_plan_cannot_be_paused_or_resumed(client, account):
    plan = client.post(f"/v1/accounts/{account}/plans", json=sip()).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    client.patch(url, json={"status": "paused"})
    assert client.delete(url).status_code == 204
    for status in ("paused", "active"):
        assert client.patch(url, json={"status": status}).status_code == 404


def test_resuming_before_the_first_run_keeps_the_start(client, account):
    start = (datetime.now(UTC) + timedelta(days=3)).replace(microsecond=0)
    plan = client.post(f"/v1/accounts/{account}/plans", json=sip(start_at=start.isoformat())).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    client.patch(url, json={"status": "paused"})
    resumed = client.patch(url, json={"status": "active"}).json()
    assert datetime.fromisoformat(resumed["next_run_at"]) == start


@pytest.mark.parametrize(
    "body, change, stored",
    [
        (sip(), {"amount": "15"}, "15.00000000"),
        (swp(), {"tokens": "300"}, "300.00000000"),
    ],
)
def test_change_the_amount_and_keep_everything_else(client, account, body, change, stored):
    plan = client.post(f"/v1/accounts/{account}/plans", json=body).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    res = client.patch(url, json=change)
    assert res.status_code == 200
    assert res.json() == {**plan, next(iter(change)): stored}
    assert client.get(url).json() == res.json()


def test_a_paused_plan_can_change_and_stays_paused(client, account):
    plan = client.post(f"/v1/accounts/{account}/plans", json=sip()).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    paused = client.patch(url, json={"status": "paused"}).json()
    changed = client.patch(url, json={"amount": "15"}).json()
    assert changed == {**paused, "amount": "15.00000000"}

    both = client.patch(url, json={"amount": "20", "status": "active"}).json()
    assert (both["amount"], both["status"]) == ("20.00000000", "active")


@pytest.mark.parametrize(
    "body, change, detail",
    [
        (sip(), {"tokens": "5"}, "A SIP takes amount, not tokens"),
        (swp(), {"amount": "5"}, "An SWP takes tokens, not amount"),
        (sip(currency="INR"), {"amount": "0.001"}, "Amount is too small to buy any tokens"),
        (swp(), {"tokens": "0.01"}, "Too few tokens to buy any compute"),
        (swp(), {"tokens": "1.001"}, "tokens can have at most 2 decimal places"),
        (sip(), {"amount": "0"}, None),
        (sip(), {}, None),
        # Nothing is saved when one part of the change is refused.
        (sip(), {"tokens": "5", "status": "paused"}, "A SIP takes amount, not tokens"),
    ],
)
def test_a_refused_change_leaves_the_plan_alone(client, account, body, change, detail):
    plan = client.post(f"/v1/accounts/{account}/plans", json=body).json()
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    res = client.patch(url, json=change)
    assert res.status_code == 422
    if detail:
        assert res.json()["detail"] == detail
    assert client.get(url).json() == plan


def skip(client, account, plan, run_at=None):
    return client.post(
        f"/v1/accounts/{account}/plans/{plan['id']}/skip",
        json={"run_at": run_at or plan["next_run_at"]},
    )


def test_skip_the_next_run_and_keep_the_schedule(client, account):
    start = datetime(2030, 1, 31, 9, tzinfo=UTC)
    body = sip(cadence="monthly", start_at=start.isoformat())
    plan = client.post(f"/v1/accounts/{account}/plans", json=body).json()

    res = skip(client, account, plan)
    assert res.status_code == 200
    skipped = res.json()
    assert datetime.fromisoformat(skipped["next_run_at"]) == datetime(2030, 2, 28, 9, tzinfo=UTC)
    assert {**skipped, "next_run_at": plan["next_run_at"]} == plan

    # A retry names the same run, so it doesn't skip February too.
    assert skip(client, account, plan).json() == skipped
    [run] = client.get(f"/v1/accounts/{account}/plans/{plan['id']}/runs").json()["runs"]
    assert (run["status"], run["reason"]) == ("skipped", "Skipped by you")

    # Back on the 31st afterwards, and a pause doesn't bring the skipped run back.
    assert datetime.fromisoformat(skip(client, account, skipped).json()["next_run_at"]) == datetime(
        2030, 3, 31, 9, tzinfo=UTC
    )
    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    client.patch(url, json={"status": "paused"})
    resumed = client.patch(url, json={"status": "active"}).json()
    assert datetime.fromisoformat(resumed["next_run_at"]) == datetime(2030, 3, 31, 9, tzinfo=UTC)


def test_only_the_next_run_of_an_active_plan_can_be_skipped(client, account):
    plan = client.post(f"/v1/accounts/{account}/plans", json=sip()).json()
    res = skip(client, account, plan, run_at="2030-01-01T00:00:00Z")
    assert (res.status_code, res.json()["detail"]) == (409, "That isn't the plan's next run")
    assert skip(client, account, plan, run_at="2030-01-01T00:00:00").status_code == 422

    url = f"/v1/accounts/{account}/plans/{plan['id']}"
    client.patch(url, json={"status": "paused"})
    res = skip(client, account, plan)
    assert (res.status_code, res.json()["detail"]) == (
        409,
        "Resume the plan before skipping a run",
    )
    assert skip(client, account, {**plan, "id": "nope"}).status_code == 404
