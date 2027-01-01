# token-ninja 🥷

[![CI](https://github.com/Rachit-P/token-ninja/actions/workflows/ci.yml/badge.svg)](https://github.com/Rachit-P/token-ninja/actions/workflows/ci.yml)
[![E2E iOS](https://github.com/Rachit-P/token-ninja/actions/workflows/e2e-ios.yml/badge.svg)](https://github.com/Rachit-P/token-ninja/actions/workflows/e2e-ios.yml)
[![E2E macOS](https://github.com/Rachit-P/token-ninja/actions/workflows/e2e-macos.yml/badge.svg)](https://github.com/Rachit-P/token-ninja/actions/workflows/e2e-macos.yml)
[![E2E web](https://github.com/Rachit-P/token-ninja/actions/workflows/e2e-web.yml/badge.svg)](https://github.com/Rachit-P/token-ninja/actions/workflows/e2e-web.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-3776AB?logo=python&logoColor=white)
![Expo SDK 58](https://img.shields.io/badge/Expo-SDK%2058-000020?logo=expo)

**Convert currency into compute tokens, and plan how you buy and spend them.**

<p align="center">
  <img src="docs/screenshot-wallet.png" alt="token-ninja in light mode: a wallet holding 2000 tokens, a quote of 10 USD as 1000 tokens with a Buy button, and a history showing 2500 tokens bought with 25 USD and 500 spent on 2 GPU-hours at GPU Cloud" width="320">
  <img src="docs/screenshot-wallet-dark.png" alt="The same screen in dark mode" width="320">
</p>

## The idea

We expect tokens to become an everyday digital currency. Instead of paying for compute in dollars or rupees, people and teams will hold tokens and spend them to rent compute for different tasks, such as running AI models, training jobs, rendering or data processing.

token-ninja is an app for that future. It lets you turn regular currency into tokens and manage your token balance the way you would manage an investment portfolio.

## Quickstart

Needs [uv](https://docs.astral.sh/uv/) and Node 22. No database to install: this uses SQLite.

```bash
git clone https://github.com/Rachit-P/token-ninja && cd token-ninja
./scripts/start-api-for-e2e.sh            # API on http://localhost:8000, docs at /docs
cd app && npm install && npx expo start --web   # app on http://localhost:8081
```

Or ask the API directly:

```console
$ curl -s localhost:8000/v1/quotes/purchase -H 'content-type: application/json' \
    -d '{"currency": "USD", "amount": "25"}'
{"currency":"USD","amount":"25","tokens_per_unit":"100.00000000","tokens":"2500.00"}

$ curl -s localhost:8000/v1/quotes/redemption -H 'content-type: application/json' \
    -d '{"vendor_id": "gpu-cloud", "tokens": "500"}'
{"vendor_id":"gpu-cloud","tokens":"500","tokens_per_unit":"250.00000000","unit":"GPU-hour","units":"2.0000"}
```

Recurring plans are posted by a separate worker. Run it next to the API to see SIP and SWP runs
land in the wallet:

```bash
cd api && TOKEN_NINJA_DATABASE_URL="sqlite:///$PWD/e2e.db" uv run token-ninja-scheduler
```

Stop the API with `pkill -f "uvicorn token_ninja_api"`. For Postgres and the iOS app, see
[`api/`](api/README.md) and [`app/`](app/README.md).

## Planned features

- **Currency to token conversion:** Convert fiat currency into tokens at live rates, with clear fees and conversion history.
- **Token SIP (Systematic Investment Plan), available now:** Schedule recurring purchases (daily, weekly or monthly) so you build a token balance steadily instead of buying all at once.
- **Token SWP (Systematic Withdrawal Plan), available now:** Schedule recurring spending of tokens at a vendor, for example to fund regular compute usage. Converting back to currency is planned.
- **Low-balance alert, available now:** Pick a balance to be warned at. The wallet warns when you are below it, and the plan dashboard says on which day your plans will take you there.
- **Spending by vendor, available now:** See where your tokens went over the last 7, 30 or 90 days, and how much compute they bought at each vendor.
- **Compute rental:** Spend tokens to rent compute for specific tasks.
- **Plan dashboard, available now:** See every SIP and SWP run in the next 7, 30 or 90 days with the balance after each, the projected balance, the lowest point, runs that won't post because the balance can't cover them, paused plans and the runs they've missed, and runs skipped recently. The API projects it with the scheduler's own rules (`GET /v1/accounts/{id}/plan-dashboard`).

<p align="center">
  <img src="docs/screenshot-plans.png" alt="The Recurring plans card: a weekly plan buying 10 USD of tokens and a daily plan spending 250 tokens at GPU Cloud, each with its next run time and buttons to pause it, skip its next run, change its amount or cancel it, above a form for a new plan" width="320">
  <img src="docs/screenshot-plans-dark.png" alt="The same card in dark mode" width="320">
</p>

<p align="center">
  <img src="docs/screenshot-dashboard.png" alt="The Plan dashboard card over 30 days: balance now 540, 740 in 30 days, 5,000 bought by SIPs and 4,800 spent by SWPs, lowest 140 on Dec 25, a warning that 1 run won't post, a list of upcoming weekly buys and spends with the balance after each, and a paused Render Farm plan that missed 1 run" width="320">
  <img src="docs/screenshot-dashboard-dark.png" alt="The same card in dark mode" width="320">
</p>

## How redemption works

Tokens are priced like credit card reward points: each vendor sets how many tokens one unit of its compute costs, so the same tokens stretch further at some vendors than others. For example, 500 tokens might buy 2 GPU-hours at one vendor or 125 render-minutes at another. Rates are stored as data, so adding a vendor or changing a ratio needs no code change.

## Repository layout

| Folder | What it is | Stack |
| --- | --- | --- |
| [`api/`](api/) | Backend: rates, conversion math, HTTP API | Python, FastAPI, Postgres |
| [`app/`](app/) | Client for iPhone and Mac | Expo (React Native + TypeScript) |

The two are separate apps that deploy independently and talk only over HTTP. The app's API types are generated from the backend's OpenAPI spec, and CI fails if they fall out of date. See each folder's README to run it.

```mermaid
flowchart LR
  subgraph app["app/ (Expo)"]
    UI["iPhone, Mac and web UI"] --> Client["Typed client<br/>(generated from OpenAPI)"]
  end
  subgraph api["api/ (FastAPI)"]
    Routes["/v1 routes"] --> Conv["conversion.py<br/>pure Decimal math, rounds down"]
    Routes --> DB[("Postgres<br/>currencies, vendors,<br/>accounts, ledger, plans")]
    Sched["token-ninja-scheduler<br/>exactly-once SIP / SWP runs"] --> DB
  end
  Client -- "HTTP / JSON" --> Routes
  Rates["config/rates.yaml"] -- "token-ninja-seed" --> DB
```

## Tests on every push

| Workflow | Platform | How |
| --- | --- | --- |
| CI | API and app code | pytest with Hypothesis property tests and a coverage floor, ruff, mypy (strict), TypeScript typecheck, API type drift check |
| E2E iOS | iPhone app | Maestro drives a Release build in the iOS Simulator (`app/e2e/ios`) |
| E2E macOS | Mac | Playwright drives the web build in WebKit, Safari's engine (`app/e2e/web`) |
| E2E web | Browsers | The same Playwright tests in Chromium and Firefox on Linux |

Android (Maestro on an Android emulator) will get its own workflow, reusing the same Maestro flows. See [COSTS.md](COSTS.md) for what is free and what could become paid.

## Roadmap

- [x] Currency to token quotes, per-vendor redemption quotes
- [x] iOS (Maestro) and macOS (Playwright WebKit) end-to-end tests on every push
- [x] Database migrations (Alembic)
- [x] Accounts and an append-only token ledger with balances (API; no sign-in yet)
- [x] Light and dark themes, following the device or picked in the app
- [x] Wallet in the app: balance, buy and spend from it, and transaction history
- [x] Export the transaction history as CSV
- [x] Filter the transaction history by bought or spent
- [x] Token SIP and SWP: scheduled purchases and withdrawals, run exactly once by a scheduler
- [x] Change how much a plan buys or spends, without starting it again
- [x] Skip a plan's next run, without pausing it
- [x] Plan dashboard: upcoming runs, projected balance, missed and paused instalments
- [x] Low-balance alert, with the date your plans will take you below it
- [x] Spending by vendor over 7, 30 or 90 days
- [ ] Sign-in, so accounts are protected
- [x] Web E2E in Chromium and Firefox
- [ ] Android E2E workflow

## Contributing

Ideas, bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) to set
up, run the checks and open a PR. To report a security problem, see [SECURITY.md](SECURITY.md).
