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

# Probe each role through the isolated local runner: no tools, no canary leak, no repo reads.
probe-roles:
    bun scripts/probe-roles.ts

# Print a probe packet for each role; the driver sends each to its subagent before a run.
probe-agents:
    bun scripts/pipeline.ts probe-agents

# Check one role's probe reply: only the allowed tool, no repo reads, nothing found from another role.
probe-check role file:
    bun scripts/pipeline.ts probe-check "$1" "$2"

# Print the exact input for a role: extractor, modernizer, checker, or recheck.
packet id role:
    bun scripts/pipeline.ts packet "$1" "$2"

# Validate a role's JSON reply against its schema and current packet, and write it into state.
record id role file:
    bun scripts/pipeline.ts record "$1" "$2" "$3"

# One role step through the isolated local runner: extractor, modernizer, checker, or recheck.
call id role *flags:
    bun scripts/run.ts call "$@"

# Run every section in the chapters through the local runner until none needs a role; commits as it goes.
run book chapters *flags:
    bun scripts/run.ts run "$@"

# Pick the re-check sample like `just sample`, then send each section to a fresh checker.
recheck book chapters percent seed *flags:
    bun scripts/run.ts recheck "$@"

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

# Write milestones/<n>.json for a settled batch, e.g. `just milestone-ready 1 John 1-3` (add `final` for the last).
milestone-ready n book chapters final="":
    bun scripts/milestone.ts milestone-ready "$@"

# Laptop only: GPT extraction and verification for a milestone. Resumable after a usage limit.
gpt-verify n:
    bun scripts/milestone.ts gpt-verify "$1"

# Print a mutator packet for a verified section and a mutation type.
mutator-packet id type:
    bun scripts/milestone.ts mutator-packet "$1" "$2"

# Add a mutator reply to a mutation set (tuning: John 1-3; heldout: John 4-21, frozen once added).
mutation-add set id type file:
    bun scripts/milestone.ts mutation-add "$1" "$2" "$3" "$4"

# Print the checker packet for one mutation-test item.
mutation-packet set item:
    bun scripts/milestone.ts mutation-packet "$1" "$2"

# Record a checker's reply for one mutation-test item.
mutation-record set item file:
    bun scripts/milestone.ts mutation-record "$1" "$2" "$3"

# Score a checker on a mutation set; `--verifier claude-runner` runs the local role runner and `--verifier gpt` (laptop only) runs GPT on unscored items first.
mutation-test set *flags:
    bun scripts/milestone.ts mutation-test "$@"

# List items where two verifiers disagree on a mutation set, over items with identical checker packets.
mutation-compare set a b:
    bun scripts/milestone.ts mutation-compare "$1" "$2" "$3"

# Write docs/pilot-report.md and docs/dated-views.md from committed state (the seed picks the ten sections to read).
report *seed:
    bun scripts/report.ts "$@"

# Write and validate dist/ (SQLite and JSON) from committed section state. Only gpt_verified sections ship modern text.
build:
    bun scripts/build.ts

# Browse ingested sections and triage the glossaries in a local page (http://127.0.0.1:4173).
review-local book="John":
    bun scripts/review-local.ts "$1"
