## What and why

<!-- One change per PR. Link the issue it closes, e.g. "Closes #12". -->

## How I tested it

<!-- Commands you ran, and on which simulator, device or browser for app changes. -->

## Checklist

- [ ] `ruff`, `mypy` and `pytest` pass in `api/`, and `npm run typecheck` passes in `app/`
- [ ] Changed `models.py`? Added an Alembic migration
- [ ] Changed the API? Ran `npm run gen:api` and committed `app/src/api/schema.ts`
- [ ] Changed app behaviour? Updated both the Playwright and Maestro tests
- [ ] Added a tool or service? Updated `COSTS.md`
