# token-ninja API

FastAPI + Postgres backend for token-ninja. It holds the conversion rates and does the math;
the app in `../app` only talks to it over HTTP.

## Run it locally

Requires [uv](https://docs.astral.sh/uv/) and Docker.

```bash
docker compose up -d db          # from the repo root: starts Postgres
cd api
cp .env.example .env
uv sync
uv run token-ninja-seed          # runs migrations and loads config/rates.yaml
uv run uvicorn token_ninja_api.main:app --reload
```

Interactive docs: http://localhost:8000/docs. The OpenAPI spec at
http://localhost:8000/openapi.json can generate a typed client for the app.

## How conversion works

Tokens move through two ratios, much like credit card reward points:

1. **Buying:** each currency has `tokens_per_unit`. `$25 x 100 = 2,500 tokens`.
2. **Redeeming:** each vendor sets its own `tokens_per_unit` for one unit of its compute.
   500 tokens buy 2 GPU-hours at `gpu-cloud` (250 per hour) but 125 minutes at
   `render-farm` (4 per minute).

Rates are data, not code. Edit `config/rates.yaml` and re-run the seed, or change the
`currencies` and `vendors` tables directly. Results round down, so the system never issues
more tokens or compute than was paid for.

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/health` | Liveness check |
| GET | `/v1/currencies` | Currencies you can buy tokens with |
| GET | `/v1/vendors` | Vendors and their token price per compute unit |
| POST | `/v1/quotes/purchase` | `{currency, amount}` to tokens |
| POST | `/v1/quotes/redemption` | `{vendor_id, tokens}` to vendor compute units |
| POST | `/v1/accounts` | Create an account `{name}` |
| GET | `/v1/accounts/{id}` | Account and its token balance |
| PATCH | `/v1/accounts/{id}` | Set the low-balance alert `{low_balance_alert: "500"}`, or turn it off with `null` |
| GET | `/v1/accounts/{id}/ledger` | Ledger entries, newest first (`limit`, `before_id`, and `kind`: `purchase` or `redemption`) |
| GET | `/v1/accounts/{id}/ledger.csv` | The whole ledger as a CSV download, oldest first, with the balance after each entry |
| GET | `/v1/accounts/{id}/spending?days=30` | Tokens spent at each vendor in the last `days` (1 to 90), most first, with the compute units they bought |
| POST | `/v1/accounts/{id}/purchases` | Buy tokens `{currency, amount}` into the account |
| POST | `/v1/accounts/{id}/redemptions` | Spend tokens `{vendor_id, tokens}` at a vendor |
| POST | `/v1/accounts/{id}/plans` | Create a SIP `{kind: "sip", cadence, currency, amount}` or SWP `{kind: "swp", cadence, vendor_id, tokens}`, optional `start_at` |
| GET | `/v1/accounts/{id}/plans` | Active and paused plans |
| GET | `/v1/accounts/{id}/plans/{plan_id}` | One plan |
| PATCH | `/v1/accounts/{id}/plans/{plan_id}` | Pause or resume `{status: "paused" \| "active"}`, or change what runs that haven't posted yet buy `{amount}` (SIP) or spend `{tokens}` (SWP) |
| POST | `/v1/accounts/{id}/plans/{plan_id}/skip` | Skip the next run `{run_at: <the plan's next_run_at>}`; later runs keep their times |
| DELETE | `/v1/accounts/{id}/plans/{plan_id}` | Cancel a plan (its history is kept) |
| GET | `/v1/accounts/{id}/plans/{plan_id}/runs` | What happened at each run time, newest first |
| GET | `/v1/accounts/{id}/plan-dashboard?days=30` | Upcoming runs with the balance after each, projected balance, paused plans and recently skipped runs (`days` 1 to 90) |

## Accounts and the token ledger

Each account's tokens live in an **append-only ledger**: a purchase adds an entry with positive
tokens, a redemption adds one with negative tokens, and nothing is ever updated or deleted. The
balance is the sum of the entries, so every token can be traced to the entry that moved it.

- Tokens are stored as whole hundredths (`token_cents`, an integer) so balances add up exactly on
  any database. A redemption can use at most 2 decimal places.
- A redemption that would overdraw the account returns `409 Insufficient balance`. The account row
  is locked while an entry is written, so two concurrent redemptions can't both pass the check.
- Send an `Idempotency-Key` header to make a purchase or redemption safe to retry: the same key
  returns the original entry (`200`) instead of applying it twice, and reusing a key for a
  different request returns `409`.
- `tests/test_postgres_concurrency.py` fires parallel requests at a real Postgres to prove it:
  20 redemptions racing for 10 tokens' worth of balance never overdraw it, and 10 retries with
  one key apply once. Run it with `TOKEN_NINJA_TEST_POSTGRES_URL` set to a seeded database;
  CI does.
- Purchases record that money was received; collecting payment is out of scope for now.
- **There is no sign-in yet.** An account's UUID is the only thing protecting it, so don't expose
  the API publicly until auth exists.

```console
$ curl -s localhost:8000/v1/accounts -H 'content-type: application/json' -d '{"name": "demo"}'
{"id":"d6217984-…","name":"demo","created_at":"…","balance":"0.00"}
$ curl -s localhost:8000/v1/accounts/d6217984-…/purchases -H 'content-type: application/json' \
    -H 'Idempotency-Key: first-buy' -d '{"currency": "USD", "amount": "25"}'
{"id":1,"kind":"purchase","tokens":"2500.00",…,"balance":"2500.00"}
$ curl -s localhost:8000/v1/accounts/d6217984-…/redemptions -H 'content-type: application/json' \
    -d '{"vendor_id": "gpu-cloud", "tokens": "500"}'
{"id":2,"kind":"redemption","tokens":"-500.00",…,"units":"2.0000","balance":"2000.00"}
```

## Recurring plans (SIP and SWP)

A **SIP** (systematic investment plan) buys tokens with currency on a schedule; an **SWP**
(systematic withdrawal plan) spends tokens at a vendor on a schedule. Cadence is `daily`,
`weekly` or `monthly`. The endpoints only store plans; the scheduler posts each run:

```bash
uv run token-ninja-scheduler            # checks for due plans every 60 seconds
uv run token-ninja-scheduler --once     # one pass, e.g. from cron or a Kubernetes CronJob
```

What it guarantees, and how (`src/token_ninja_api/scheduler.py`):

- **Exactly once.** Every run's ledger entry carries the idempotency key
  `plan:<plan id>:<run time>`, and `plan_runs` has a unique row per run time, written in the same
  transaction. A crash rolls back both, so a restart redoes the run cleanly.
- **Several schedulers can run at once.** On Postgres each plan is claimed with
  `SELECT … FOR UPDATE SKIP LOCKED`, so parallel workers split the due plans.
  `tests/test_postgres_concurrency.py` starts four schedulers over 20 due plans and checks that
  all 40 runs post exactly once.
- **Bounded catch-up.** After downtime, the most recent `TOKEN_NINJA_SCHEDULER_MAX_CATCH_UP` (3,
  at least 1) missed runs are posted and older ones are recorded as skipped, so a week offline doesn't buy
  a week of tokens at once.
- **Skipped, not stuck.** A run that can't post (an SWP with too few tokens, a vendor that was
  removed) is recorded as skipped with the reason, and the plan carries on. A run time that
  already has a record is stepped over rather than failing the plan's transaction on every pass.
- **One bad plan can't stop the rest.** An unexpected error in one plan is logged, that plan is
  retried on the next pass, and the other due plans still run. The loop survives a failed pass
  (say, the database restarting); `--once` exits with status 1 if any plan failed, for cron.
- **No drift.** Run times are computed from the first run, not the previous one
  (`schedule.py`, property-tested with Hypothesis). A monthly plan from 31 January runs on
  28 or 29 February and then 31 March again. Times are UTC.
- **Pause and resume.** Nothing posts while a plan is paused, including a run that fell due just
  before the pause but hadn't posted yet. Resuming picks up at the next run time from now and
  doesn't make up the runs missed while paused. Repeating a pause or resume changes nothing, and a
  cancelled plan stays cancelled. All status changes go through one transition table in
  `plan_lifecycle.py`. A paused plan shows `paused_at`.
- **Skip one run.** Skipping records the plan's next run as skipped and moves on to the one after,
  with the schedule unchanged. The request names the run, so a retry can't skip two, and it is
  refused once that run has posted.
- A scheduled run follows the
  same rules as a manual one: same rounding, same overdraft check, same account lock.

Ledger entries made by a plan have its `plan_id`.

### Plan dashboard

`GET /v1/accounts/{id}/plan-dashboard?days=30` answers "if nothing else changes, what will my
plans do?". It is read-only and replays the scheduler's rules on plain values
(`projection.py`, no database, property-tested with Hypothesis):

- Runs from every active plan are taken in time order, so a SIP that buys first funds an SWP
  later the same day. The response lists each run with the tokens it moves and the balance after.
- An SWP run the balance can't cover at that point is shown as skipped, as the scheduler would
  skip it. So is a run whose currency or vendor is gone or whose amount converts to nothing.
- Overdue runs (the scheduler hasn't reached them) are marked `overdue`; beyond
  `TOKEN_NINJA_SCHEDULER_MAX_CATCH_UP` they are shown as missed, matching the catch-up rule.
- Totals: balance now, projected balance, tokens in and out, and the lowest balance and when.
- If the account has a low-balance alert, `low_balance_at` is the first run that takes the balance
  below it. It is null when the balance is below the alert already.
- Paused plans show how many run times passed while paused and when they would run if resumed
  now. Skipped runs from the last `days` are listed, newest first.
- It uses today's prices and assumes no other buys or spends. All math is in whole token cents,
  like the ledger, so the totals are exact.

## Database migrations

The schema is managed by [Alembic](https://alembic.sqlalchemy.org) in `migrations/`.
`token-ninja-seed` applies them for you. After changing `models.py`:

```bash
uv run alembic revision --autogenerate -m "describe the change"   # review the file it writes
uv run alembic upgrade head
```

A test fails if the models and migrations disagree, and CI also runs the migrations on Postgres.
**Upgrading a database made before migrations existed** (by the old `create_all` seed): run
`uv run alembic stamp 0001` once, then `uv run token-ninja-seed`.

## Layout

```
src/token_ninja_api/
  conversion.py   pure conversion math (reused later by SIP/SWP jobs)
  models.py       SQLAlchemy tables
  schemas.py      request and response shapes
  routers/        HTTP endpoints, versioned under /v1 (catalog, quotes, accounts)
  seed.py         migrates the database and loads config/rates.yaml
migrations/       Alembic migrations
```

## Tests

```bash
uv run pytest --cov   # in-memory SQLite, no Postgres needed; fails under 85% coverage
uv run ruff check .
uv run ruff format --check .
uv run mypy           # strict type checking
```

`tests/test_conversion_properties.py` uses [Hypothesis](https://hypothesis.readthedocs.io) to
check the money rules on thousands of generated inputs: conversions never over-issue tokens or
compute, never round by a full quantum or more, and more money never buys fewer tokens.
