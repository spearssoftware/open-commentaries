# Modernized Classic Commentaries

Status: Draft (replaces the October 12, 2026 spec)
Date: 2026-12-19
Summary: Agents modernize Matthew Henry's Concise Commentary on John idea for idea, check each
other until they agree, cross-check with GPT at milestones, and publish the result with the
original as an open dataset. Kevin approves this plan and makes one go/no-go call after John.

## What changed from the October spec

The October spec put Kevin in every step: approving glossaries, reviewing every Stage 1 section,
tuning prompts, adjudicating every flag, resolving stuck sections, and committing state. That is
where the work stalled. This spec keeps the goal and the Stage 0 work and changes how the work is
done:

| Area | October | Now |
|---|---|---|
| Kevin's role | Reviewer, adjudicator, prompt tuner, committer | Two gates: approve this plan, and go/no-go after John |
| Fidelity target | Word for word, sentence for sentence | Idea for idea, no interpretation |
| Where models run | `claude -p` and `codex exec` on Kevin's Mac, every call | The Claude roles run through the isolated `claude -p` runner on Kevin's laptop (cloud subagents are the fallback); GPT runs through `codex exec` on the laptop at milestones |
| Checking | GPT verifies every round | An independent Claude checker every round, run in text mode with no tools; GPT verifies every settled section at milestones |
| Human review | Assigned reviewers on a private review site, blind decisions, adjudication | Real readers using the product; reports come in as GitHub issues. The review site is retired. |
| Stuck sections | `needs_human`, resolved by Kevin | Agents rerun or withhold them; withheld sections ship with the original only |
| Commits | Kevin commits | Agents work on branches, open PRs, and merge when CI passes |

## Problem and goals

Public-domain Bible commentaries are free, but their 18th- and 19th-century English is a barrier
for modern readers. Copyrighted modern editions exist (Zondervan's *New Matthew Henry
Commentary*) but cannot be redistributed. No open, modernized dataset exists
(`docs/prior-art.md`).

Goals:

1. Modernize Matthew Henry's Concise Commentary on the Gospel of John (21 chapters) into plain
   contemporary English that says what Henry meant, idea for idea, with nothing added and nothing
   lost. It should read like a modern study Bible's notes.
2. Run the whole pipeline with agents. Kevin is not a step in the loop.
3. Measure whether the checks work (mutation test, GPT agreement) so the go/no-go rests on
   evidence, not on Kevin rereading sections.
4. Publish the original, the modern text, the verification evidence, and parallel Berean Standard
   Bible (BSB) verse text as an open dataset that BibleMarker and any other Bible app can use with
   no AI at runtime.
5. Measure usage on John and project it to all of Henry Concise so Kevin can decide whether to
   scale.

Guiding rule: when readability and fidelity conflict, fidelity wins. When the agents cannot agree
that a section is faithful, the section ships with the original only.

## Non-goals

Out of scope permanently:

- BibleMarker app code. The sidebar card and any "report a problem" link are built in
  `spearssoftware/BibleMarker`.
- Writing original commentary or editorial notes.
- Correcting, softening, or removing the author's views, including dated or harsh views.
- Gender-inclusive or otherwise updated wording that changes the author's word choice (see
  Fidelity rules).
- Condensing or summarizing. Every idea stays.
- Any AI call at runtime in a consuming app.
- Using any copyrighted modernized edition as input or reference.
- An assigned human review workflow.

Deferred to later phases:

- Books other than John, and the rest of Henry Concise (after the go/no-go in this spec).
- Other commentaries (Henry Complete, Barnes, JFB, Clarke, Gill).
- Writing content for the `editorial_note` field.
- A SWORD module build.
- Submitting the dataset to HelloAO.
- Integrating the release into Gnosis (`spearssoftware/gnosis`).
- Running the GPT check in the cloud with an OpenAI API key (see Open questions).

## Fidelity rules

### The target

An **idea** is one thing Henry says: a claim, warning, exhortation, promise, question, prayer, or
condition, together with how strongly he says it and who or what it is about.

The modern text must carry every idea in the original and no other idea. Wording, sentence
breaks, and sentence structure are free. Meaning is not.

### What the modernizer may do

- Replace archaic words and forms with the modern word for what Henry meant in his day
  (`glossary/drift.json`, for example "conversation" → "conduct"). Choosing the right sense of an
  archaic word is required, not forbidden; it is translation, not interpretation.
- Split long sentences, merge short ones, and reorder clauses within a sentence.
- Use modern punctuation, short sentences, and a modern study-Bible register.
- Keep Henry's memorable turns of phrase where they still read clearly.

### What counts as interpretation (never allowed)

- **Added ideas.** Explanations, background facts, applications, cross-references, or
  conclusions Henry did not state.
- **Resolved ambiguity.** If Henry's words can be read two ways, the modern text keeps both
  readings open. If that cannot be done in modern English, the section is withheld rather than
  guessed.
- **Named referents.** A pronoun is never replaced with a name or title ("he" never becomes
  "Jesus" or "Peter"). No proper noun or title appears that the original section lacks.
- **Changed strength.** Hedging and intensity stay as they are, using the equivalences in
  `glossary/strength.json`. "Shall" is rendered by sense, future ("will") or obligation ("must").
- **Changed form.** Questions stay questions, conditionals stay conditional, exhortations stay
  exhortations, and negation and quantifier scope are preserved ("not all" never becomes
  "all ... not").
- **Softened or sharpened theology.** No idea is made gentler, harsher, more modern, or more
  doctrinally precise than Henry made it.
- **Reordered argument.** Ideas keep Henry's order within the section, because the sequence of
  his argument is part of what he meant.

### Kept from October

- **Protected words.** Generic "man", "men", and "mankind" stay. Group nouns stay ("the Jews"
  never becomes "the Jewish leaders"). Titles stay ("Christ" stays "Christ", "Lord" stays
  "Lord"). Theological terms in `glossary/locked.json` are not swapped for other terms.
- **Capitalization** of pronouns referring to God follows the source.
- **Scripture.** Henry's quotations are kept verbatim as he wrote them. His Scripture references
  are kept, and none are added.
- **Dated views.** Kept as written and tagged `dated_view`. Never edited.

## Roles

### People

- **Kevin (owner).** Approves this plan. Reads the John report and decides go/no-go. Keeps his
  laptop on and signed in to Codex so the milestone session can run. Owns the Cloudflare and
  OpenAI accounts. Nothing else.
- **Readers.** Anyone using the dataset, starting with Kevin's pastor reading it in BibleMarker.
  They report problems; they are not assigned work.
- **Consumers.** BibleMarker and third-party developers who download release files.

### Agents

All agents run on Kevin's Claude subscription, except the GPT verifier. The four roles below run
through the isolated `claude -p` runner on Kevin's laptop (`just run`, `just call`, `just
recheck`), which calls each role in text mode with an empty tool list, the role file body as the
system prompt, and the packet on stdin. In a cloud session, where `claude -p` is not signed in,
they run as Claude Code subagents instead (the cloud fallback). The role files are the same in
both.

- **Driver** (a Claude Code session, on the laptop by default). Runs the loop for a batch of
  sections, runs the code checks, records results through `just` recipes, tunes prompts within
  the limits below, commits state on a branch, opens PRs, and merges them when CI passes. On the
  laptop `just run` routes the calls itself; in the cloud fallback the driver relays each packet
  to a subagent. The driver never writes modern text or judges fidelity itself; it routes work
  between the roles below.
- **Idea extractor** (`.claude/agents/idea-extractor.md`). Lists the ideas in one
  original section. Run twice per section in separate fresh contexts.
- **Modernizer** (`.claude/agents/modernizer.md`). Writes the modern text from the
  original and the idea ledger, and revises it against flags.
- **Checker** (`.claude/agents/checker.md`). Compares the modern text with the
  original idea by idea and returns `pass` or flags. It never sees the modernizer's prompt, its
  reasoning, or earlier drafts.
- **Mutator** (`.claude/agents/mutator.md`). Plants one known error in a verified
  section for the mutation test.
- **Milestone session** (a Claude Code session on Kevin's laptop). Runs `just gpt-verify` and
  `just mutation-test --verifier gpt`, commits the results on a branch, and opens a PR. It only
  runs commands; it does not judge fidelity.
- **GPT verifier** (`codex exec` on Kevin's OpenAI plan, through the existing isolated runner in
  `src/models/`). Extracts ideas independently and verifies every settled section at a
  milestone. A different model family from everything else.

### Isolation

The independence of the checker is what makes "the agents agree" mean anything, so it is
enforced, not assumed.

- Each role runs in a fresh context with its role file as its system prompt. Role files hold the
  role's full instructions; `CLAUDE.md` holds only the driver's runbook and no fidelity
  instructions.
- Extractor, checker, and mutator have no tools. Their whole input is a **packet** built by code
  (`just packet <id> <role>`), which the runner (or, in the cloud fallback, the driver) passes
  verbatim. The packet's
  SHA-256 is recorded with the result, and `just record` rejects a result whose packet hash does
  not match what code would build now.
- The checker packet holds the original text, the idea ledger, the current modern text, the code
  check results, the checker's own earlier flags for this section, and the modernizer's short
  notes on those flags, labeled as claims rather than evidence. It never holds the modernizer's
  role file, its reasoning, or earlier drafts.
- **Runner checks (laptop).** Every call gets a fresh empty working directory, stdin only, and an
  env allowlist. It runs with `--tools ""`, `--safe-mode`, and `--setting-sources ""`. The call
  fails if the init event lists any tool, MCP server, slash command, skill, or installed plugin
  (the CLI's built-in plugins cannot be turned off and are allowed), if a hook event appears, if
  the model calls a tool, or if any file is left in the working directory. Output is checked against the
  role's schema, and the record checks (packet hash, sentence indexes, empty text, judgment
  coverage) share the same 2 retries. Not checked per call: managed (admin) settings and
  managed-plugin hooks, which `--safe-mode` does not disable.
- Each laptop session starts with `just probe-roles`, which sends each role's probe through the
  runner with a canary `CLAUDE.md` and `AGENTS.md` planted above the temp directory, and fails if
  the role has a tool, can read the repo, or shows the canary. An isolation failure during a run
  stops it (exit 3). The canary probe covers the probe's own calls only, not every call. The CLI
  also adds its own environment context (working directory, date, account context) beyond the
  role body, which the runner does not control.
- **Cloud fallback (subagents).** Each cloud driver session starts with `just probe-agents`,
  which prints a probe packet asking each tool-less role to list its tools, read a repo file,
  leave a canary string where another agent could find it, and look for a canary left by an earlier role. The driver sends the probes one
  at a time, in order, and `just probe-check` checks each reply. The run stops if any role has a
  tool beyond `ReportFindings` (listed only so the role file can name an explicit, harmless
  allowlist: it posts to the host UI, cannot read files, and nothing can read back what it
  posts), can read the repo, or finds another role's canary. The harness's own reply channel to
  the driver (`SubagentHandback`) may be reported and is allowed. Claude Code reads role files at
  session start, so a role-file change takes effect only in a new session.
- The GPT verifier keeps the October isolation unchanged: fresh empty temp directory, stdin only,
  settings, memory, tools, and instruction files disabled, read-only sandbox.

### What a same-family checker costs

Say it plainly in the README and the report:

- The Claude checker and the Claude modernizer share training, priors, and blind spots. Errors
  Claude tends to make and not notice (for example smoothing a harsh line, or treating "he" as
  obviously "Jesus") are the errors a Claude checker is least likely to flag.
- Models tend to rate text in their own family's style as better. The checker may accept a
  fluent paraphrase that a different model would question.
- The mutation test measures whether the checker catches errors we plant. It cannot measure
  errors Claude makes naturally and never notices. Only an outside reader of a different kind
  (GPT, or a human) can.

That is why the GPT milestone check exists, why its disagreement rate is a go-bar item, and why
no section ships on Claude-only agreement.

## Stages

1. **Stage 0: preparation (done, October 12–13, 2026).** Sources acquired and recorded, John
   ingested (138 section files), glossaries built and approved (`just glossary-check` passes),
   review site deployed.
2. **Stage 1a: retool (code only, no modern text).**
   - Remove the review site, reviewer scripts, and the human-review fields and recipes.
   - Write the role files, packet and record recipes, code checks, settle logic, and the state
     invariant tests.
   - Add the milestone recipes on top of the existing `codex exec` runner.
   - Update the README's AI notice to the process in this spec.
   - Agents merge each PR when CI passes.
3. **Stage 1b: tune on John 1–3.**
   1. Generate the mutation sets once (see Mutation test) and commit them. The held-out set is
      frozen from here on.
   2. Run the loop on John 1–3.
   3. The driver revises the role files as needed (see Tuning), reruns, and scores the checker on
      the tuning mutation set.
   4. Stop when the tuning set meets the mutation thresholds and the withheld rate is ≤ 15%, or
      after 5 prompt versions. If 5 versions do not get there, stop and report to Kevin; that is
      an early no-go signal.
   5. **Milestone 1:** GPT verifies John 1–3.
4. **Stage 2: John 4–21.** Run in three batches, John 4–9, 10–15, and 16–21. Each batch ends
   with a milestone. Sections from earlier batches are rerun if role or prompt versions changed.
5. **Stage 3: report and release candidate.**
   - Final milestone: GPT verifies every section still waiting for it (`agent_verified`), and
     scores the held-out mutation set.
   - The Claude checker scores the held-out mutation set.
   - Write `docs/pilot-report.md` and `docs/dated-views.md`.
   - Build `dist/` and attach it to a draft GitHub release.
   - Kevin reads the report and decides go/no-go, which covers both publishing John and scaling
     to the rest of Henry Concise.
   - If GPT is unavailable, the report and `dist/` may be written with sections still waiting for
     it. The report is then headed provisional, those sections ship the original only, and both are
     rebuilt after GPT has run (Kevin, 2026-12-28).

## Per-section loop

The driver runs this for each section in a batch. A **round** is one modernizer draft and the checks
on it; the round limit counts checker calls. Round 0 is the first check; at most 4
revise-and-recheck rounds follow. Three drafts in a row that fail a blocking code check also
withhold the section, so a draft the checker never sees cannot loop forever.

1. **Ingest (code, done in Stage 0).** `original_text`, `original_sentences`, references, and
   code-detected quotation spans.
2. **Extract ideas.** The idea extractor runs twice, in separate fresh contexts. Each idea has:
   - text
   - `modality`: `assertion`, `exhortation`, `warning`, `promise`, `question`, `prayer`, or
     `conditional`
   - `strength`: the original's hedging or intensity words, or `none`
   - `referents`: who or what it is about, in Henry's own words
   - the indices of the original sentences it comes from

   Each extraction also marks quotation spans.
3. **Reconcile the ledger (code).** The ledger is the union of both extractions, matched by
   sentence indices and text similarity; anything code cannot match is kept as a separate idea.
   Ideas whose modality or strength differ between extractions are marked `disputed`, and the
   checker must rule on them explicitly. Quotation spans are the union of both extractions and
   the code-detected spans.
4. **Modernize.** The modernizer writes `modern_text` and `modern_heading` from the original and
   the ledger.
5. **Code checks.** See Data and interfaces. A blocking failure goes straight back to the
   modernizer without a checker call.
6. **Check.** The checker returns, for every ledger idea, one of `same`, `missing`, `changed`,
   `weakened`, `strengthened`, `form_changed`, or `referent_changed`; a list of ideas present in
   the modern text that the original lacks (`added`); a ruling on each `disputed` idea; and a
   ruling on each code-check warning. Any verdict other than `same`, any `added` idea, and any
   rejected warning is a blocking flag. `voice` and `dated_view` notes do not block.
7. **Revise.** The modernizer revises with the open flags attached and may answer a flag with a
   short note. Steps 5–6 repeat. The checker sees the note but is told that a note is not
   evidence; only the text counts. A flag the checker drops after a note is recorded as
   `withdrawn_after_note` and listed in the report.
8. **Settle (code).** The section becomes `agent_verified` only if, in the final round:
   - the checker passed
   - no blocking code check fails
   - every `disputed` idea has a ruling

   If a limit is reached first, the section becomes `withheld` with the open flags
   recorded.
9. **Sample re-check.** After a batch settles, a fresh checker context re-checks a 20% random
   sample of its `agent_verified` sections (seed recorded). A section it fails goes back into the
   loop. The disagreement rate goes in the report.

## Milestones and the GPT cross-check

A **milestone** is the end of a batch: John 1–3, 4–9, 10–15, 16–21, and the final pass before
the report.

1. **Ready.** When every section in the batch is `agent_verified` or `withheld` and the batch PR
   is merged, the driver writes `milestones/<n>.json` (batch, sections, commit SHA) on `main` and
   reports that the milestone is ready.
2. **Start.** The project's main session starts a Claude Code session on Kevin's laptop, in a
   clone of the repo with `codex` signed in, with the instruction to run milestone `<n>`. A
   one-time setup step (Remote Control in that folder) makes this possible; see Open questions.
3. **Run.** The milestone session pulls `main` and runs:
   - `just gpt-verify <n>`: for every `agent_verified` section in the milestone, GPT extracts its
     own idea list from the original, then verifies the modern text against the original, its own
     ideas, and the reconciled ledger, with the same verdict vocabulary as the checker. Ideas GPT finds that the ledger lacks are added to the
     ledger and count as `missing` if the modern text lacks them. Results are written into state
     with the GPT model ID.
   - On the final milestone only, `just mutation-test heldout --verifier gpt`.

   Usage-limit stops are resumable, as in October.
4. **Return.** The milestone session commits on a branch `milestone/<n>`, opens a PR, and stops.
   The driver merges it when CI passes. The milestone session does nothing else on the laptop.

### What happens when GPT disagrees

- A GPT blocking flag on an `agent_verified` section moves it to `gpt_flagged`. It ships with
  the original only.
- The section goes back into the loop with the GPT flag attached as an **external flag**.
  The modernizer revises against it. The Claude checker must also pass the revision, but it
  cannot close or withdraw an external flag.
- Only a GPT pass at the next milestone closes the flag. The final milestone exists partly for
  this. If the modernizer answered the flag and the checker passed the text unchanged, GPT looks at
  the same text once more, under the same limit.
- A section GPT flags a second time (one revision against its flags did not satisfy it)
  becomes `withheld`. The limit is `gpt_round_trips_max` in `config/go-bar.json`.
- Every first-pass GPT flag on a Claude-verified section is counted in the report as a possible
  checker miss. GPT can be wrong too, so the count is reported as disagreement, not as proven
  error, and no Claude session decides which model was right.

### If the laptop is off

Milestones wait. Batches run only through the cloud fallback (subagents), because the local
runner needs the laptop. Nothing ships and only a provisional report can be written until every
milestone has run. The driver notes in the batch PR that a milestone is waiting.

## Tuning (what agents may change)

- The driver may revise the modernizer, checker, and extractor role files. Each change bumps the
  role's version, and the next run regenerates affected sections.
- A checker change must be motivated by a tuning-set mutation miss or a false positive, and every
  checker change reruns the full tuning mutation set. The modernizer and checker files are never
  changed in the same PR, so a gain can be attributed.
- Agents may add entries to `glossary/drift.json` and `glossary/strength.json`, and must re-run
  `just glossary-approve` with a note naming the agent and the reason. Removing a term from
  `glossary/locked.json` or changing a protected word needs Kevin.
- **Agents never change** the go-bar thresholds (`config/go-bar.json`), the held-out mutation
  set, or the protected-word list. CI fails a PR that changes any of them unless it carries the
  `kevin-approved` label, which only Kevin applies. This keeps the agents from moving the
  goalposts they are measured against.

## Reader reports

Deferred (Kevin, December 14, 2026): the issue form and triage below are not built in Stage 1a.
The state schema already carries reader flags so they can be added later without a migration.

Real readers are the human check. The flow:

1. The repo has a GitHub issue form, "Report a modernization problem", that asks for the section
   reference, what seems wrong, and whether it is a meaning problem or a wording problem.
   BibleMarker can link to it from the card (BibleMarker's work, out of scope here). Until then,
   Kevin can pass on a reader's comment, for example his pastor's, by opening an issue or telling
   the project chat.
2. A triage agent reads each new issue, adds the section ID, and labels it `meaning` or `wording`.
3. A `meaning` report becomes an external flag on the section, like a GPT flag: the section ships
   with the original only and goes back through the loop and the next GPT milestone. A reader's
   flag is never closed by a model without a text change.
4. A `wording` report is fixed in the loop and does not withdraw the modern text.
5. Confirmed meaning reports on sections that had passed both checks are counted as misses in the
   next report. Two or more in John is a stop sign for scaling, whatever the other numbers say.
6. The agent answers the issue with what changed and closes it when the fix ships.

Issue text written by readers is public on GitHub. The README and the issue form say so.

## Data and interfaces

### Repository layout

| Path | Contents |
|---|---|
| `sources/`, `SOURCES.md`, `ERRATA.md` | Unchanged from Stage 0 |
| `glossary/` | `locked.json`, `drift.json`, `strength.json`, `candidates.json` (unchanged format) |
| `.claude/agents/` | Role files: `idea-extractor.md`, `modernizer.md`, `checker.md`, `mutator.md`, each with a version in its front matter |
| `CLAUDE.md` | The driver's runbook. No fidelity instructions. |
| `prompts/` | GPT prompts for `codex exec` (extract, verify), versioned. Never shown to Claude roles. |
| `config/go-bar.json` | Go-bar thresholds. Kevin-only. |
| `config/protected-words.json` | The protected words. Kevin-only. |
| `data/<commentary_id>/<book>/` | Per-section state files, the source of truth |
| `mutations/tuning/`, `mutations/heldout/` | Mutation sets, one file per item, append-only. `heldout/` is frozen. |
| `mutation-results/<set>/<verifier>/` | Each checker's flags on each mutation-test item |
| `samples/` | Re-check samples with their seeds |
| `docs/milestone-session.md` | The laptop session's runbook and one-time setup |
| `milestones/` | One file per milestone: batch, sections, commit, GPT results summary |
| `.github/ISSUE_TEMPLATE/` | The reader report form (deferred) |
| `docs/pilot-report.md`, `docs/dated-views.md` | Written in Stage 3 by `just report` |
| `docs/pilot-notes.md` | The driver's hand-written notes, copied into the pilot report |
| `src/models/` | Existing isolated runner, used for `codex exec` at milestones and kept for an API-key path later |
| `review-site/`, review scripts | Removed in Stage 1a |

### Section state file

Changes from October: `claims` becomes `ideas`; `modern_sentences` and sentence alignment are
dropped; `reviews` and `human_edited` are dropped; `review_status` becomes `status`; external
flags and GPT results are added.

- `id`, `commentary_id`, `kind`, `seq`, `osis_start`, `osis_end`, `chapter`, `heading`,
  `original_text`, `original_sentences`, `references`: unchanged
- `quotes`: an array of `{ span, osis, source: extractor | gpt | code, kjv_match, kjv_text, bsb_text, bsb_note }`
- `ideas`: an array of `{ n, text, modality, strength, referents, sentences, found_by: [extractor_1, extractor_2, gpt], disputed, alternative?, ruling? }`
  (`alternative` is the other extractor's reading of a disputed idea)
- `modern_heading`, `modern_text`, `text_hash`
- `code_checks`: an array of `{ check, result: pass | fail | warn, detail, checker_ruling? }`
- `extractions`: each extractor's raw result `{ by, packet_hash, role_version, ideas, quote_spans }`, kept for audit and reconciliation
- `rounds`: an array of `{ round, cycle, kind, modern_heading, modern_text, modernizer_packet_hash, modernizer_version, notes, check }`
  - `cycle` is 0 at first and goes up by one for every GPT pass that flagged the section, so the
    round limit applies to each return from GPT separately.
  - `kind` is `draft`, or `recheck` for a sample re-check of settled text.
  - `notes` is an array of `{ about: <flag type> | typo, idea?, note }`.
  - `check` is null when a blocking code check sent the text back without a checker call;
    otherwise `{ packet_hash, role_version, verdict, judgments, added, flags }`.
  - Each flag is `{ type, idea?, detail, origin: checker | gpt | reader, status: open | withdrawn_after_note | closed, issue? }`.
- `external_flags`: open and closed flags from GPT and readers. Only a later GPT pass closes them.
- `gpt`: an array of `{ milestone, text_hash, model, verdict, flags, packet_hash, date }`
- `status`: `unprocessed` | `agent_verified` | `gpt_verified` | `gpt_flagged` | `withheld`
  - An `agent_verified` section may still have an open outside flag: the Claude checker passed
    a revision, and the flag waits for GPT at the next milestone.
- `withheld_reason`: why a section is withheld, or null
  - `gpt_verified` means the Claude checker and GPT both passed the current `text_hash`.
- `ai_modernized`: true when `modern_text` is non-null
- `tags`: may include `dated_view`, `pipeline_error`, `reader_reported`
- `editorial_note`: always null in this phase
- `provenance`: `{ role_versions, prompt_versions, glossary_hash, modernizer_model, checker_model, gpt_model, source_edition, generated_at }`

### Code checks

**Blocking.** A failure sends the text back to the modernizer.

- The OSIS reference set in the modern text equals the set in the original. Inferred references
  are exempt.
- Every quotation span appears verbatim in the modern text.
- No proper noun or title appears in the modern text that the original section lacks.
- No protected word is lost: outside quotation spans, the modern text has at least as many of
  each protected word as the original.

**Warnings.** The checker must rule on each one; a rejected warning is a blocking flag.

- A locked theological term in the original does not appear in the modern text.
- A proper noun or number in the original is missing from the modern text.
- The ratio of modern to original character length is above 1.3 (likely added explanation) or
  below 0.7 (likely dropped content).
- A `glossary/drift.json` word appears in the modern text outside quotation spans.
- A quotation span has `kjv_match` of `loose` or `none`.

**Dropped from October**, because they enforce word-level fidelity rather than idea-level:
sentence alignment, exact lemma counts for locked terms, negation word counts, and the 0.8 lower
length bound. Negation scope and strength are now judged per idea by the checker and GPT.

### Mutation test

- **Types:** dropped idea, added explanation, weakened strength, strengthened strength, question
  turned into statement, removed conditional, exhortation turned into assertion, pronoun replaced
  with a name, narrowed group noun, flipped negation scope, softened theology.
- **Sets:** generated by the mutator, from John 1–3 for the tuning set and from John 4–21 for the
  held-out set (applied after those sections settle), one mutation per item, with type and
  location recorded. At least 10 items per type in each set. A type that John 1–3 has too few
  places for is topped up from John 4–9 sections, one item per type per section. A section with a
  tuning item never gets a held-out item, and the reverse, so the held-out set stays independent.
  The tuning set is used during tuning; the held-out set is scored only in Stage 3.
- **Scoring:** a catch requires a blocking flag of the matching kind at the mutated idea.
  The unmutated verified texts of the set's chapters are mixed in as controls to measure false
  positives; any blocking flag on a control counts. Tuning controls come from John 1–3 only, and
  held-out controls leave out sections that hold a tuning item. Each flag type that counts as a catch is
  listed per mutation type in `src/pipeline/mutation.ts`. A mutation the code checks already
  catch is rejected when it is added, since it would not test the checker.
- **Run by:** the Claude checker (`just mutation-test`; `--verifier claude-runner` runs it through
  the local runner) and, at the final milestone, GPT.

### Release artifacts

Unchanged from October except:

- `sections` drops `human_edited`; the `reviews` table is removed; `review_status` becomes
  `status`; a `gpt` table holds GPT verdicts; `meta.human_review_coverage` becomes
  `meta.gpt_verified_coverage`.
- `modern_sentences` and the `overrides` table are removed; `claims` becomes `ideas`; `rule_checks`
  becomes `code_checks`; `sections` gains `withheld_reason`, `quotes` gains `source`, and `rounds`
  has `cycle` and `kind` instead of `verifier_model` and `contest`.
- **Which sections ship modern text:** only `gpt_verified`. Everything else ships with
  `modern_text` null and the original only. For those sections the audit data keeps verdicts and
  flag types but drops draft texts, notes, code checks, and flag details, which can quote a draft.
  `withheld_reason` ships as recorded, so readers can see why a section has no modern text.
- **Replaced draft texts never ship.** `rounds.modern_text` is null unless it is the section's final
  text. Flag details and notes on `gpt_verified` sections do ship, and may quote a replaced draft.

### Commands (`justfile`)

| Recipe | Purpose |
|---|---|
| `just setup` / `check` / `test` / `lint` / `fmt` | Unchanged |
| `just ingest <book>` | Unchanged |
| `just probe-roles` | Probe each role through the local runner: no tools, no repo reads, no canary leak |
| `just probe-agents` | Cloud fallback: confirm tool-less subagents have no tools and cannot read the repo |
| `just packet <id> <role>` | Print the exact input for a role |
| `just probe-check <role> <file>` | Check one role's probe reply |
| `just record <id> <role> <file>` | Validate a role's JSON output and its packet hash, and write it into state |
| `just call <id> <role>` | One role step through the local runner: build the packet, run the role, record |
| `just run <book> <chapters>` | Loop every section in the chapters through the local runner, committing as it goes |
| `just recheck <book> <chapters> <percent> <seed>` | Pick the re-check sample, then send each section to a fresh checker through the runner |
| `just checks <id>` | Run the code checks |
| `just settle <id>` | Apply the settle rules |
| `just status <book> [<chapters>]` | Counts by status, open flags, what is next |
| `just sample <book> <chapters> <percent> <seed>` | Select the re-check sample (written to `samples/`) |
| `just pipeline-error <id> <reason>` | Withhold a section after malformed output |
| `just reset <id> [modernize\|extract]` | Clear results so a section runs again after a role or glossary change |
| `just mutator-packet <id> <type>` / `just mutation-add <set> <id> <type> <file>` | Build a mutation set item |
| `just mutation-packet <set> <item>` / `just mutation-record <set> <item> <file>` | Run a checker on one item by hand |
| `just mutation-test <set> [--verifier claude\|claude-runner\|gpt]` | Score a checker on a mutation set; `claude-runner` runs the local role runner |
| `just mutation-compare <set> <a> <b>` | List items where two verifiers disagree, over items with identical checker packets |
| `just milestone-ready <n> <book> <chapters> [final]` | Write the milestone file for a settled batch |
| `just gpt-verify <milestone>` | Laptop only: GPT extraction and verification for a milestone |
| `just report` | Write `docs/pilot-report.md` and `docs/dated-views.md` |
| `just build` | Write `dist/` |
| `just release <version>` | Build, tag, and create a draft GitHub release |

## Running the loop

- **On the laptop (default).** The driver is a Claude Code session in a clone of this repo.
  `just run <book> <chapters>` calls the roles through the isolated runner, commits state after
  every section outcome, and refuses to run on `main` or with uncommitted role or glossary
  changes. It works one batch per branch and opens one PR per batch. CI runs `just check`, which
  includes the state invariant tests. The driver merges when CI passes.
- **Exit codes.** Exit 2 (usage limit, auth, timeout, or other CLI error): the run saved and
  committed what is done; rerunning `just run` resumes from state without repeating recorded
  calls. Exit 3 (isolation check failed): the run stops with no resume command, and Kevin is
  told.
- **Cloud fallback.** The driver can instead be a Claude Code cloud session in the
  open-commentaries project, with this repo attached and push access, calling the roles as
  subagents. `claude -p` is not signed in there.
- **Usage limits.** Both paths draw on Kevin's Claude subscription, the same limits he uses day
  to day. When a limit stops a run, the driver commits what is done and stops. State in git
  lets the next session resume without repeating completed calls. A scheduled routine in the
  project restarts the driver after limits reset (see Open questions).
- **Malformed output.** The same role call is retried up to 2 times. Then the section is tagged
  `pipeline_error`, set to `withheld`, and retried first on the next run.
- **Prompt or glossary change.** Sections whose role versions, prompt versions, or
  `glossary_hash` differ are regenerated. Their `text_hash` changes, so earlier GPT passes stop
  counting.

## Go bar for John

Kevin decides go/no-go after John. The report shows each item against `config/go-bar.json`:

| Item | Threshold |
|---|---|
| Held-out mutation catch rate, Claude checker | ≥ 90% overall, ≥ 80% for every type |
| Held-out mutation catch rate, GPT | Reported (it is the outside check, not the one being tuned) |
| False positives on unmutated sections | ≤ 10% |
| First-pass GPT blocking flags on Claude-verified sections | ≤ 10% |
| Sample re-check disagreement | ≤ 10% |
| Sections shipping modern text (`gpt_verified`) | ≥ 80% |
| `pipeline_error` at the end | 0 |
| Confirmed reader meaning reports on sections that passed both checks | 0 (2 or more is a stop) |

The report also includes:

- section counts, agent calls, tokens where reported, wall-clock time, and usage-limit stops
- the round-count distribution and the withheld rate with reasons
- the GPT disagreement breakdown by flag type, and every `withdrawn_after_note` flag
- the upper 95% bound on the GPT-observed checker miss rate
- a usage projection to all of Henry Concise, scaled by original word count
- 10 randomly chosen sections side by side, original and modern, for Kevin to read if he wants a
  first-hand look (optional; about 10 minutes)
- the same-family limitation, in plain words

## Edge cases

- **A source typo or scan error.** `original_text` is unchanged, the error goes in `ERRATA.md`,
  and the modernizer may render the obvious intended word and must say so in the round's notes.
- **Henry quotes without a reference.** The extractor infers the OSIS reference with
  `inferred: true`.
- **Henry quotes loosely or from another KJV printing.** The span is still kept exactly as he
  wrote it, and the warning fires.
- **Text-critical passages** (for example John 5:4 and John 7:53–8:11). `bsb_text` is null and
  `bsb_note` explains why.
- **A section spans chapters.** Filed under the chapter of `osis_start`.
- **Dated or harsh views.** Kept faithfully, tagged `dated_view`, listed in
  `docs/dated-views.md`.
- **An idea cannot be made modern without resolving an ambiguity.** The section is withheld and
  the reason recorded. Withheld sections are listed in the report.
- **Agents disagree indefinitely.** The round cap and the two-round-trip GPT limit end it with
  `withheld`.

## Constraints

- **Runtime.** TypeScript (strict, no `any`, named exports) on Bun, Bun's built-in SQLite, `just`.
- **AI access.**
  - Claude roles run through the isolated `claude -p` runner on Kevin's laptop, on his Claude
    subscription. Cloud sessions run them as Claude Code subagents instead (the fallback), since
    `claude -p` is not signed in there.
  - GPT runs only through `codex exec` on Kevin's laptop, at milestones.
  - No API keys in the repo or in CI. No AI calls in CI.
  - Model IDs are recorded for every call.
- **Sources.** Public domain originals only, as recorded in `SOURCES.md`.
- **Licensing.** Code MIT; modernized text and verification data CC0 1.0; originals, KJV, and
  BSB public domain. Reader issue text is public on GitHub under GitHub's terms.
- **Testing.**
  - Existing unit tests (splitter, references, KJV spans, glossary, ingest round trip).
  - A unit test for each code check and for ledger reconciliation.
  - An end-to-end test with recorded stub role outputs covering: pass on the first round, pass
    after revision, withheld after the round limit, a disputed idea, a note-withdrawn flag, a GPT
    flag that the Claude checker cannot close, a reader flag, resume after an interruption, and
    malformed output.
  - State invariant tests over every committed state file: no section is `agent_verified` or
    `gpt_verified` while a blocking code check fails or a disputed idea has no ruling; no
    `gpt_verified` section has an open external flag or lacks a GPT pass on its current
    `text_hash`. Packet hashes are checked when each result is recorded.
  - The guarded-files check for `config/go-bar.json`, `mutations/heldout/`, and the protected
    words.
  - A schema test that validates `dist/`.
- **CI.** GitHub Actions runs `just check`.

## Acceptance criteria

1. Stage 1a: the review site, reviewer scripts, and human-review fields are gone; the role files,
   recipes, and tests above exist; `just check` passes.
2. `just probe-roles` passes on the laptop, or `just probe-agents` in a cloud session.
3. At the end of Stage 1b, `just mutation-test tuning` meets the Claude checker thresholds, or the
   run stopped after 5 prompt versions and reported.
4. Every section in John ends `gpt_verified`, `gpt_flagged`, or `withheld`, with no
   `pipeline_error`.
5. Every milestone file exists with its GPT results, and every `gpt_verified` section has a GPT
   pass on its current `text_hash`.
6. The held-out mutation set is unchanged since its first commit, and both checkers were scored
   on it.
7. Given `just build`, `dist/` passes the schema test and `modern_text` is null for every section
   that is not `gpt_verified`.
8. `docs/pilot-report.md` covers every go-bar item and every report item above.
9. The README explains the AI process, the same-family limitation,
   GPT coverage, and where the originals are. (How to report a problem is added with the
   deferred issue form.)
10. No PR that changes a guarded file was merged without the `kevin-approved` label.

## Decisions

| Decision | Choice | Why | Decided by |
|---|---|---|---|
| Kevin's gates | Plan approval and go/no-go after John | He was the bottleneck | Kevin |
| Fidelity target | Idea for idea, no interpretation | The modern version of what Henry meant | Kevin |
| Where the daily loop runs | The isolated `claude -p` runner on Kevin's laptop; cloud subagents are the fallback (Kevin, 2026-12-19) | Runs on his laptop, with the isolation enforced in code on every call | Kevin |
| GPT cross-check | `codex exec` from one laptop session at milestones | Keeps a different model family in the loop, and one GPT pass per milestone is far fewer calls than one per section | Kevin |
| Human review | Real readers, through GitHub issues | Assigned review is where the work stalled | Kevin |
| Scope | Henry Concise, John first | Unchanged | Kevin |
| Claude roles in text mode | Role file body as the system prompt, empty tool list, packet on stdin; the role files are unchanged | Enforced per call and matches the role contract; subagents stay as the cloud fallback | Kevin, 2026-12-19 |
| Checker isolation | Tool-less call, code-built packet with recorded hash, never sees modernizer instructions | The only thing that makes same-family agreement mean something | Agent |
| What ships | `gpt_verified` only | Nothing ships on Claude-only agreement | Agent |
| GPT flags | Block shipping; only a GPT pass closes them; withheld after two round trips; no Claude adjudication | A Claude session deciding Claude vs. GPT would undo the cross-check | Agent |
| Protected words | Kept from October | Kevin decided them in October, and they are the common silent drifts that "no interpretation" forbids | Kevin (October), kept by agent |
| Sentence alignment, lemma counts, negation counts | Dropped | Word-level rules that would block faithful idea-level rewrites | Agent |
| Length ratio | Warning above 1.3 or below 0.7 | Long output signals added explanation | Agent |
| Round cap | Round 0 plus 4 revisions | One more than October, since no human resolves stuck sections | Agent |
| Batches | John 1–3, 4–9, 10–15, 16–21 | Four milestones; small enough to catch prompt problems early | Agent |
| Tuning limit | 5 prompt versions on John 1–3, then report | Stops an endless tuning loop | Agent |
| Guarded files | Go bar, held-out mutations, protected words need `kevin-approved` | Agents must not move their own goalposts | Agent |
| Reader-report stop | 2 or more confirmed meaning misses in John stops scaling | Real readers are the only outside human signal | Agent |
| Review site | Retired; code removed in Stage 1a | No assigned reviewers | Agent, following Kevin |
| Release | Draft GitHub release; publishing is part of the go | Releasing is public and Kevin's call | Agent |
| Dated views, Scripture quotes, ESV/NASB, licenses, stack, commentary ID | Unchanged from October | Still right | Kevin (October) |

## Open questions

1. **Laptop session setup.** Owner: Kevin, once. Run Remote Control in a clone of this repo on
   the laptop, with `codex` signed in, so the project's main session can start milestone sessions
   there. Steps: `docs/milestone-session.md`.
2. **Restart routine.** Owner: Kevin, once. Agree to a routine in the project that restarts the
   driver after usage limits reset.
3. **Cloudflare review site.** Owner: Kevin. The deployed Worker and D1 database are no longer
   used and can be deleted in his Cloudflare account. Agents have no Cloudflare access.
4. **BibleMarker report link.** Owner: Kevin. A "Report a problem" link on the card, pointing at
   the issue form, is BibleMarker work.
5. **OpenAI API key later.** If Kevin adds a key as a secret for cloud sessions, the GPT check can
   run every round instead of at milestones. Nothing else in this spec changes.
6. **How BibleMarker consumes commentaries.** Unchanged from October.
