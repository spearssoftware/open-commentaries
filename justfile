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

# Stamp today's approval date into the glossaries after a reviewed change.
glossary-approve:
    bun scripts/glossary-approve.ts

# Check that the glossaries cover every candidate and carry an approval date (required before Stage 1).
glossary-check:
    bun scripts/glossary-check.ts

# Print a probe packet for each role; the driver sends each to its subagent before a run.
probe-agents:
    bun scripts/pipeline.ts probe-agents

# Check one role's probe reply: no tools beyond TodoWrite, and it could not read the repo.
probe-check role file:
    bun scripts/pipeline.ts probe-check "$1" "$2"

# Print the exact input for a role: extractor, modernizer, checker, or recheck.
packet id role:
    bun scripts/pipeline.ts packet "$1" "$2"

# Validate a role's JSON reply against its schema and current packet, and write it into state.
record id role file:
    bun scripts/pipeline.ts record "$1" "$2" "$3"

# Run the code checks on a section's latest modern text.
checks id:
    bun scripts/pipeline.ts checks "$1"

# Apply the settle rules: agent_verified, withheld at a limit, or not yet settled.
settle id:
    bun scripts/pipeline.ts settle "$1"

# Counts by status, open flags, and what each unfinished section needs next.
status book chapters="":
    bun scripts/pipeline.ts status "$1" "$2"

# Pick the re-check sample of agent_verified sections, e.g. `just sample John 1-3 20 7`.
sample book chapters percent seed:
    bun scripts/pipeline.ts sample "$1" "$2" "$3" "$4"

# Withhold a section whose role output stayed malformed after 2 retries.
pipeline-error id +reason:
    bun scripts/pipeline.ts pipeline-error "$@"

# Clear a section's results so it runs again (from: modernize keeps the ledger; extract does not).
reset id from="modernize":
    bun scripts/pipeline.ts reset "$1" "$2"

# Browse ingested sections and triage the glossaries in a local page (http://127.0.0.1:4173).
review-local book="John":
    bun scripts/review-local.ts "$1"
