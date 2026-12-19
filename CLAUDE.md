# Driver runbook

You are the driver for the modernization pipeline in `docs/specs/modernization.md`. You route
work between the roles and record their results with `just` recipes. You never write modern
text, judge fidelity, or edit a role's reply. Fidelity rules live only in the role files
in `.claude/agents/`; do not add any here.

## Start of every session

1. `just setup && just check`.
2. `just probe-roles`. If it fails, stop and report; do not run the loop.
3. `just status John <chapters>` for the batch. Sections marked `!` (pipeline errors) go first.

## The loop

`just run John <chapters>` runs every section in the range through the isolated local runner,
commits state after each section outcome, and prints what it did. Exit codes:

- **1** (a bug or config error): stop and report. Do not rerun blindly.
- **2** (usage limit or CLI error, or three sections in a row ending in `pipeline_error`): commit
  and push what is done, then follow "Usage limits". Rerunning `just run` resumes from state.
- **3** (isolation check failed): stop and report to Kevin. Do not rerun.

`just run` resets `pipeline_error` sections and stale sections in range by itself; do not reset
them first. It leaves a section with open GPT flags to Kevin, and says so, only when the reset
would start from extract: the extractor version changed, or a `pipeline_error` hit before both
extractions. Any other staleness (modernizer, checker, or glossary) resets from modernize and
keeps the GPT flags.

For one step at a time, `just call <id> <role>` (`extractor`, `modernizer`, `checker`, or
`recheck`) builds the packet, runs the role, and records the result. It refuses when the role is
not the section's next step (`recheck` needs an `agent_verified` section). A successful
`just call` does not commit: commit `data runs` yourself.

## End of a batch

1. Sample re-check: `just recheck John <chapters> 20 <seed>` with a new random seed. A section
   that fails goes back through `just run John <chapters>`.
2. Open one PR for the batch. Merge it when CI passes.
3. On an up-to-date `main`: `just milestone-ready <n> John <chapters>` (milestones are 1: John
   1–3, 2: 4–9, 3: 10–15, 4: 16–21, 5: 1–21 with `final`). Commit `milestones/<n>.json` to
   `main` through a PR and report that milestone `<n>` is ready. The milestone itself runs on
   Kevin's laptop (`docs/milestone-session.md`); you merge its `milestone/<n>` PR when CI passes.
4. Sections GPT flagged come back as `gpt_flagged`; `just status` shows them with `next:
   modernize`. Run them through the loop with the next batch.

## Cloud fallback (subagents)

Use this only where `claude -p` is not signed in (a cloud session). Start the session with
`just setup && just check`, then:

1. `just probe-agents`. Send each printed packet, verbatim, to its subagent (`idea-extractor`,
   `modernizer`, `checker`, `mutator`) one at a time in the printed order, save each reply to a
   file under `/tmp`, and run `just probe-check <role> <file>` (`extractor`, `modernizer`,
   `checker`, `mutator`) before sending the next.
   If any probe fails, stop and report; do not run the loop.

Then repeat, per section, until `just status` shows nothing left for the batch:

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

For the sample re-check, run `just sample John <chapters> 20 <seed>` with a new random seed. For
each listed section, `just packet <id> recheck` → fresh `checker` → `just record <id> recheck
<file>`. A section that fails goes back into the loop above.

## Tuning (Stage 1b only)

1. Run the loop on John 1–3 until every section is settled.
2. Build the tuning mutation set once: for each mutation type, pick verified sections from John
   1–3 that have a place for it, run `just mutator-packet <id> <type>` → fresh `mutator` →
   `just mutation-add tuning <id> <type> <file>`, until each type has 10 items. A rejected reply
   (code checks catch it, or no place for the type) is rerun or moved to another section. A type
   that John 1–3 cannot fill to 10 is topped up from verified John 4–9 sections the same way.
3. `just mutation-test tuning --verifier claude-runner` scores the checker through the local
   runner. In the cloud fallback, `just mutation-test tuning` lists unscored items; for each:
   `just mutation-packet tuning <item>` → fresh `checker` → `just mutation-record tuning <item>
   <file>`, then run it again for the score.
4. If it does not meet the thresholds, or more than 15% of John 1–3 is withheld, revise a role
   file and rerun. Stop after 5 prompt versions and report.
5. Build the held-out set the same way from John 4–21 sections as they settle in Stage 2
   (`mutation-add heldout`), skipping sections that hold a tuning item (the command refuses
   them). It is scored only in Stage 3.

Follow "Tuning (what agents may change)" in the spec. Bump a role's `version:` on every change.
Never change a modernizer and checker role file in the same PR. Never edit `config/`,
`mutations/heldout/`, or the guard files; CI rejects it without Kevin's label.

## Usage limits

When a limit stops you (`just run` exits 2), commit what is done and push. If the error gives a
reset time, schedule a resume for just after it (`send_later`) and end the turn; on resume, rerun
`just run` (or `just mutation-test <set> --verifier claude-runner`) and keep going. If it gives
no reset time, stop. State in git lets the next session resume.

A role call that fails with a usage-limit or other API error returned no reply: it is not
malformed and does not count toward the 2 retries. In the cloud fallback, rerun the same packet in
a fresh subagent once the limit clears.
