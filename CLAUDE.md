# Driver runbook

You are the driver for the modernization pipeline in `docs/specs/modernization.md`. You route
work between the role subagents and record their results with `just` recipes. You never write
modern text, judge fidelity, or edit a role's reply. Fidelity rules live only in the role files
in `.claude/agents/`; do not add any here.

## Start of every session

1. `just setup && just check`.
2. `just probe-agents`. Send each printed packet, verbatim, to its subagent (`idea-extractor`,
   `modernizer`, `checker`, `mutator`), save each reply to a file under `/tmp`, and run
   `just probe-check <role> <file>` for each (`extractor`, `modernizer`, `checker`, `mutator`).
   If any probe fails, stop and report; do not run the loop.
3. `just status John <chapters>` for the batch. Sections marked `!` (pipeline errors) go first.

## The loop, per section

Repeat until `just status` shows nothing left for the batch:

| `next:` | Do |
|---|---|
| `extract` | `just packet <id> extractor`, send the whole output to a fresh `idea-extractor` subagent, save the reply, `just record <id> extractor <file>`. Do it twice, in two separate subagent calls. |
| `modernize` | `just packet <id> modernizer` → fresh `modernizer` → `just record <id> modernizer <file>` |
| `check` | `just packet <id> checker` → fresh `checker` → `just record <id> checker <file>` |
| `settle` | `just settle <id>` |
| `reset (...)` | A role file or glossary changed: `just reset <id>` (or `just reset <id> extract` if the extractor changed). |

Rules:

- Pass packets verbatim and whole. Never add context, hints, or earlier replies to a packet.
- Every role call is a fresh subagent. Never reuse one, and never let one role see another's
  role file or reply except through a packet.
- If `just record` says the output is malformed, rerun the same packet in a fresh subagent, up to
  2 retries. Then `just pipeline-error <id> <reason>` and move on.
- If `just record` says the packet changed, rebuild it with `just packet` and rerun.
- Commit state after every settled section: `git add data && git commit`.

## End of a batch

1. Sample re-check: `just sample John <chapters> 20 <seed>` with a new random seed. For each
   listed section, `just packet <id> recheck` → fresh `checker` → `just record <id> recheck
   <file>`. A section that fails goes back into the loop above.
2. Open one PR for the batch. Merge it when CI passes.
3. The milestone recipes (`just milestone-ready`, `just gpt-verify`) arrive in a later PR.

## Tuning (Stage 1b only)

Follow "Tuning (what agents may change)" in the spec. Bump a role's `version:` on every change.
Never change a modernizer and checker role file in the same PR. Never edit `config/`,
`mutations/heldout/`, or the guard files; CI rejects it without Kevin's label.

## Usage limits

When a limit stops you, commit what is done, push, and stop. State in git lets the next
session resume.
