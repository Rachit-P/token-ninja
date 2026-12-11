"""Concurrency checks that need a real Postgres (SQLite has a single writer, so it can't race).

Skipped unless TOKEN_NINJA_TEST_POSTGRES_URL points at a database that has been migrated and
seeded (`token-ninja-seed`). CI's migrations-postgres job runs them.
"""

import os
from collections import Counter
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from token_ninja_api.db import get_session
from token_ninja_api.main import create_app

POSTGRES_URL = os.environ.get("TOKEN_NINJA_TEST_POSTGRES_URL")
pytestmark = pytest.mark.skipif(not POSTGRES_URL, reason="TOKEN_NINJA_TEST_POSTGRES_URL not set")


@pytest.fixture
def pg_client() -> Iterator[TestClient]:
    assert POSTGRES_URL is not None
    engine = create_engine(POSTGRES_URL, pool_size=25)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    def override_session() -> Iterator[Session]:
        with factory() as session:
            yield session

    app = create_app()
    app.dependency_overrides[get_session] = override_session
    with TestClient(app) as client:
        yield client
    engine.dispose()


def run_parallel(
    client: TestClient, n: int, path: str, json: dict[str, str], **kw: object
) -> Counter[int]:
    with ThreadPoolExecutor(max_workers=n) as pool:
        futures = [pool.submit(client.post, path, json=json, **kw) for _ in range(n)]
        return Counter(f.result().status_code for f in futures)


def test_parallel_redemptions_never_overdraw(pg_client: TestClient) -> None:
    account = pg_client.post("/v1/accounts", json={"name": "race"}).json()["id"]
    pg_client.post(f"/v1/accounts/{account}/purchases", json={"currency": "USD", "amount": "1"})

    codes = run_parallel(
        pg_client,
        20,
        f"/v1/accounts/{account}/redemptions",
        {"vendor_id": "render-farm", "tokens": "10"},
    )

    assert codes == Counter({201: 10, 409: 10})
    assert pg_client.get(f"/v1/accounts/{account}").json()["balance"] == "0.00"


def test_parallel_retries_with_one_idempotency_key_apply_once(pg_client: TestClient) -> None:
    account = pg_client.post("/v1/accounts", json={"name": "retry"}).json()["id"]

    codes = run_parallel(
        pg_client,
        10,
        f"/v1/accounts/{account}/purchases",
        {"currency": "USD", "amount": "1"},
        headers={"Idempotency-Key": "same"},
    )

    assert codes == Counter({201: 1, 200: 9})
    assert pg_client.get(f"/v1/accounts/{account}").json()["balance"] == "100.00"
