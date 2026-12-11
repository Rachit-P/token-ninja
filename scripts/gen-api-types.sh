#!/usr/bin/env bash
# Regenerate app/src/api/schema.ts from the API's OpenAPI spec.
# The spec is built straight from the code, so no running server or database is needed.
# CI runs this and fails if the committed file is out of date.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SPEC="$(mktemp -t token-ninja-openapi.XXXXXX)"
trap 'rm -f "$SPEC"' EXIT

(cd "$ROOT/api" && uv run --quiet python -c \
  "import json; from token_ninja_api.main import app; print(json.dumps(app.openapi()))") > "$SPEC"
(cd "$ROOT/app" && npx -y openapi-typescript@7.13.0 "$SPEC" -o src/api/schema.ts)
