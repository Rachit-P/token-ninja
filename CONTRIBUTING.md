# Contributing to token-ninja

Thanks for helping. This guide gets you from a fresh clone to a pull request.

## Set up

You need [uv](https://docs.astral.sh/uv/) and Node 22. Docker is optional (only for Postgres).
iOS work also needs a Mac with Xcode 26 or later.

```bash
git clone https://github.com/Rachit-P/token-ninja && cd token-ninja
(cd api && uv sync)
(cd app && npm install)
```

`api/` and `app/` are independent apps that talk only over HTTP. Each has its own README with
the details.

## Run the checks CI runs

```bash
cd api
uv run ruff check . && uv run ruff format --check .
uv run mypy
uv run pytest --cov

cd ../app
npm run typecheck
npm test            # unit tests for the wallet and plan state (node --test)
```

End-to-end tests need the API running (`./scripts/start-api-for-e2e.sh`). See
[app/README.md](app/README.md#end-to-end-tests) for Playwright (web and Mac) and Maestro (iOS).
The two suites check the same behaviour, so change both together.

## Ground rules

- **Money math lives in `api/src/token_ninja_api/conversion.py`** and always rounds down, so the
  system never issues more tokens or compute than was paid for. Add a property test in
  `tests/test_conversion_properties.py` for any new rule.
- **Rates are data, not code.** New currencies and vendors go in `api/config/rates.yaml`.
- **Changed `models.py`?** Add a migration with `uv run alembic revision --autogenerate`, and
  review it. The ledger is append-only: never add code that updates or deletes entries.
- **Changed the API?** Run `npm run gen:api` in `app/` and commit `src/api/schema.ts`. CI fails
  if it's stale.
- **Touching Expo?** Read `app/AGENTS.md` first, and add native packages with `npx expo install`.
- **Adding a tool or service?** Update [COSTS.md](COSTS.md) with what it costs now and later.

## Pull requests

- Branch from `main` and open the PR against `main` (avoid stacking PRs on other branches).
- Keep a PR to one change, and say how you tested it.
- CI must be green. The macOS end-to-end jobs take 15 to 20 minutes.

## Reporting bugs and ideas

Open an [issue](https://github.com/Rachit-P/token-ninja/issues/new/choose). For security
problems, follow [SECURITY.md](SECURITY.md) instead.

By contributing you agree that your work is licensed under the [Apache License 2.0](LICENSE).
