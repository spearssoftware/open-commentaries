# Task runner for open-commentaries. `just` with no arguments lists these.

set positional-arguments

[private]
default:
    @just --list

# Install dependencies.
setup:
    bun install

# CI gate: lint, type-check, and tests.
check: lint typecheck test

# Run the unit and integration tests.
test *args:
    bun test "$@"

# Lint and check formatting.
lint:
    bunx biome check .

# Type-check without emitting.
typecheck:
    bunx tsc --noEmit

# Apply formatting and safe lint fixes.
fmt:
    bunx biome check --write .

# Download the pinned sources (first run) or report upstream drift (later runs).
fetch-sources:
    bun scripts/fetch-sources.ts

# Re-hash the committed sources offline against sources/manifest.json.
verify-sources:
    bun test tests/sources.test.ts

# Parse the sources into section state files, e.g. `just ingest John`.
ingest book:
    bun scripts/ingest.ts "$1"

# Make one real isolated call to each model CLI and check that nothing leaks in.
probe-models:
    bun scripts/probe-models.ts

# Collect glossary candidates from both models, one isolated call per chapter. Resumable.
glossary-candidates book:
    bun scripts/glossary-candidates.ts "$1"

# Stamp today's approval date into the glossaries (Kevin, after review).
glossary-approve:
    bun scripts/glossary-approve.ts

# Check that the glossaries cover every candidate and carry an approval date (required before Stage 1).
glossary-check:
    bun scripts/glossary-check.ts

# Browse ingested sections and triage the glossaries in a local page (http://127.0.0.1:4173).
review-local book="John":
    bun scripts/review-local.ts "$1"
