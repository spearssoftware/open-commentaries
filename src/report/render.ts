// Renders docs/pilot-report.md and docs/dated-views.md (spec "Go bar for John").
import type { Milestone } from "../pipeline/milestone.ts";
import {
  MIN_PER_TYPE,
  MUTATION_TYPES,
  type MutationItem,
  type MutationResult,
} from "../pipeline/mutation.ts";
import { isBlocking } from "../pipeline/packet.ts";
import type { CallRecord } from "../pipeline/usage-log.ts";
import type { SectionState } from "../types.ts";
import {
  checkerCalls,
  countBy,
  firstPass,
  pickShipped,
  recheckedBeforeGpt,
  rechecks,
  recordedScore,
  shortId,
  stateCalls,
  statusCounts,
  typesBelow,
  upperBound95,
  usageRows,
  withdrawnFlags,
} from "./stats.ts";

export interface GoBar {
  heldout_catch_rate_claude_overall: number;
  heldout_catch_rate_claude_per_type: number;
  false_positive_rate_max: number;
  gpt_first_pass_flag_rate_max: number;
  sample_recheck_disagreement_max: number;
  gpt_verified_share_min: number;
  pipeline_errors_max: number;
  reader_meaning_misses_max: number;
}

export interface ReportInput {
  book: string;
  sections: SectionState[];
  milestones: Milestone[];
  heldoutItems: MutationItem[];
  claudeResults: MutationResult[];
  gptResults: MutationResult[];
  runs: CallRecord[];
  /** Sections drawn into a re-check sample, over every sample file. */
  sampled: number;
  words: { book: number; all: number };
  goBar: GoBar;
  /** Hand-written notes, added at the end as they are. */
  notes: string;
  seed: number;
  date: string;
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
const share = (x: number) => `${Math.round(x * 100)}%`;
const num = (n: number) => Math.round(n).toLocaleString("en-US");
const cell = (text: string) => text.replaceAll("|", "\\|").replace(/\s*\n\s*/g, "<br>");
const table = (head: string[], rows: (string | number)[][]) =>
  [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.map((c) => cell(String(c))).join(" | ")} |`),
  ].join("\n");
const details = (summary: string, body: string) =>
  `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;
const reference = (s: SectionState) =>
  s.osis_start === s.osis_end ? `${s.osis_start} (intro)` : `${s.osis_start}–${s.osis_end}`;
const ships = (s: SectionState) => (s.status === "gpt_verified" ? "modern + original" : "original");

function goBarRows(r: ReportInput): string[][] {
  const bar = r.goBar;
  const claude = recordedScore(r.heldoutItems, r.claudeResults);
  const gpt = recordedScore(r.heldoutItems, r.gptResults);
  const below = typesBelow(claude, bar.heldout_catch_rate_claude_per_type);
  const first = firstPass(r.sections);
  const re = rechecks(r.sections);
  const counts = statusCounts(r.sections);
  const total = r.sections.length;
  const best = counts.gpt_verified + counts.agent_verified;
  const errors = r.sections.filter((s) => s.tags.includes("pipeline_error")).length;
  const readerFlags = r.sections.flatMap((s) =>
    s.external_flags.filter((f) => f.origin === "reader"),
  );
  const met = (ok: boolean) => (ok ? "Met" : "**Missed**");
  const scoredAll = !claude.missing.length;
  return [
    [
      "Held-out mutation catch rate, Claude checker",
      `≥ ${share(bar.heldout_catch_rate_claude_overall)} overall, ≥ ${share(bar.heldout_catch_rate_claude_per_type)} for every type`,
      `${pct(claude.caught, claude.scored)} (${claude.caught}/${claude.scored}); types below: ${below.join(", ") || "none"}`,
      met(
        scoredAll &&
          !below.length &&
          claude.caught / claude.scored >= bar.heldout_catch_rate_claude_overall,
      ),
    ],
    [
      "Held-out mutation catch rate, GPT",
      "Reported only",
      `${pct(gpt.caught, gpt.scored)} (${gpt.caught}/${gpt.scored})`,
      "Reported",
    ],
    [
      "False positives on unmutated sections, Claude checker",
      `≤ ${share(bar.false_positive_rate_max)}`,
      `${pct(claude.falsePositives, claude.controls)} (${claude.falsePositives}/${claude.controls})`,
      met(claude.falsePositives / claude.controls <= bar.false_positive_rate_max),
    ],
    [
      "First-pass GPT blocking flags on Claude-verified sections",
      `≤ ${share(bar.gpt_first_pass_flag_rate_max)}`,
      `${pct(first.flagged.length, first.checked)} (${first.flagged.length}/${first.checked})`,
      met(first.flagged.length / first.checked <= bar.gpt_first_pass_flag_rate_max),
    ],
    [
      "Sample re-check disagreement",
      `≤ ${share(bar.sample_recheck_disagreement_max)}`,
      `${pct(re.disagreed, re.checked)} (${re.disagreed}/${re.checked})`,
      met(
        re.checked === r.sampled &&
          re.disagreed / re.checked <= bar.sample_recheck_disagreement_max,
      ),
    ],
    [
      "Sections shipping modern text (`gpt_verified`)",
      `≥ ${share(bar.gpt_verified_share_min)}`,
      `${pct(counts.gpt_verified, total)} (${counts.gpt_verified}/${total})`,
      counts.agent_verified
        ? `**Missed for now.** Provisional: between ${pct(counts.gpt_verified, total)} and ${pct(best, total)} once GPT has checked the waiting sections`
        : met(counts.gpt_verified / total >= bar.gpt_verified_share_min),
    ],
    [
      "`pipeline_error` at the end",
      String(bar.pipeline_errors_max),
      String(errors),
      met(errors <= bar.pipeline_errors_max),
    ],
    [
      "Confirmed reader meaning reports",
      String(bar.reader_meaning_misses_max),
      `${readerFlags.length} reports recorded`,
      readerFlags.length
        ? "Needs review"
        : "**Not measured.** Nothing has been published to readers",
    ],
  ];
}

function gaps(r: ReportInput): string {
  const by = (status: SectionState["status"]) => r.sections.filter((s) => s.status === status);
  const noGpt = r.milestones.filter((m) => !m.gpt).map((m) => m.milestone);
  const lines = [
    [by("agent_verified"), "passed the Claude checker and wait for GPT"],
    [by("gpt_flagged"), "were flagged by GPT and not yet revised"],
    [by("unprocessed"), "never went through the pipeline"],
  ] as const;
  return [
    ...lines
      .filter(([sections]) => sections.length)
      .map(
        ([sections, why]) =>
          `- **${sections.length} section(s)** ${why}: ${sections.map(reference).join(", ")}.`,
      ),
    ...(noGpt.length
      ? [
          `- **Milestones ${noGpt.join(", ")}** have no GPT results of their own. GPT's first look at every section was the final milestone.`,
        ]
      : []),
  ].join("\n");
}

function mutationSection(r: ReportInput): string {
  const claude = recordedScore(r.heldoutItems, r.claudeResults);
  const gpt = recordedScore(r.heldoutItems, r.gptResults);
  const at = (s: typeof claude, t: string) =>
    `${s.perType[t]?.caught ?? 0}/${s.perType[t]?.items ?? 0}`;
  const short = MUTATION_TYPES.filter((t) => (claude.perType[t]?.items ?? 0) < MIN_PER_TYPE);
  return `${table(
    ["Planted error", "Claude checker", "GPT"],
    [
      ...MUTATION_TYPES.map((t) => [`\`${t}\``, at(claude, t), at(gpt, t)]),
      ["**All**", `${claude.caught}/${claude.scored}`, `${gpt.caught}/${gpt.scored}`],
      [
        "False positives on controls",
        `${claude.falsePositives}/${claude.controls}`,
        `${gpt.falsePositives}/${gpt.controls}`,
      ],
    ],
  )}
${short.length ? `\nThe spec asks for at least ${MIN_PER_TYPE} items of each type. Short of that: ${short.map((t) => `\`${t}\``).join(", ")}.\n` : ""}
GPT's controls are only the sections it had just passed, because flagged sections left the control
group before this test ran. Its false-positive rate is therefore flattering, and does not say how
many of its flags on real sections were false alarms.`;
}

function disagreement(r: ReportInput): string {
  const { checked, flagged } = firstPass(r.sections);
  const flags = flagged.flatMap((s) =>
    (s.gpt[0]?.flags ?? []).filter(isBlocking).map((flag) => ({ s, flag })),
  );
  const withdrawn = withdrawnFlags(r.sections);
  const re = recheckedBeforeGpt(r.sections);
  return `GPT's first pass flagged ${flagged.length} of ${checked} sections the Claude checker had passed, with
${flags.length} blocking flags. The upper 95% bound on the GPT-observed checker miss rate is
**${(100 * upperBound95(flagged.length, checked)).toFixed(1)}%** (one-sided, exact binomial). GPT can be wrong too, so this counts disagreement, not proven error.

GPT flagged ${re.flagged} of the ${re.passed} sections that had also passed a Claude sample re-check before GPT saw them.
A clean re-check shows that Claude agrees with itself, not that the text is right.

${table(
  ["Flag type", "Flags", "Sections"],
  countBy(flags, (f) => f.flag.type).map(([type, n]) => [
    `\`${type}\``,
    n,
    new Set(flags.filter((f) => f.flag.type === type).map((f) => f.s.id)).size,
  ]),
)}

${details(
  `Every first-pass GPT flag (${flags.length})`,
  table(
    ["Section", "Now", "Type", "What GPT said"],
    flags.map(({ s, flag }) => [reference(s), s.status, flag.type, flag.detail]),
  ),
)}

**Checker flags withdrawn after a modernizer note:** ${withdrawn.length || "none"}.
${withdrawn.map((w) => `\n- ${shortId(w.section)}, \`${w.flag.type}\`: ${w.flag.detail}`).join("")}`;
}

function usage(r: ReportInput): string {
  const rows = usageRows(r.runs);
  const calls = stateCalls(r.sections);
  const factor = r.words.all / r.words.book;
  const loop = rows.filter((x) => x.purpose === "loop");
  const perCall = (roles: string[]) => {
    const used = loop.filter((x) => roles.includes(x.role));
    const n = used.reduce((sum, x) => sum + x.calls, 0);
    const mean = (pick: (x: (typeof used)[number]) => number) =>
      n ? used.reduce((sum, x) => sum + pick(x), 0) / n : 0;
    return {
      output: mean((x) => x.outputTokens),
      cost: mean((x) => x.costUsd ?? 0),
      minutes: mean((x) => x.minutes),
    };
  };
  const modernizer = perCall(["modernizer"]);
  const checker = perCall(["checker", "recheck"]);
  const projected = (pick: (x: typeof modernizer) => number) =>
    factor * (calls.modernizer * pick(modernizer) + calls.checker * pick(checker));
  const stops = rows.reduce((n, x) => n + x.stopped, 0);
  const isolation = rows.reduce((n, x) => n + x.isolationFailures, 0);
  return `**Calls behind the current results,** counted from section state. These are minimums: retries, and
rounds cleared by a reset, leave no trace there.

${table(
  ["Role", "Calls for this book", `Projected for the whole commentary (× ${factor.toFixed(1)})`],
  [
    ["Extractor", calls.extractor, num(calls.extractor * factor)],
    ["Modernizer", calls.modernizer, num(calls.modernizer * factor)],
    ["Checker, re-checks included", calls.checker, num(calls.checker * factor)],
    ["GPT (extract and verify)", calls.gpt, num(calls.gpt * factor)],
  ],
)}

The projection scales by source words: ${num(r.words.book)} here, ${num(r.words.all)} in the whole commentary.

**Logged usage.** Only calls through the local runner are logged. The first pass over the book ran
as cloud subagents, which left no record of tokens, time, or limit stops, and GPT's usage was not
logged either.

${table(
  [
    "Purpose",
    "Role",
    "Calls",
    "Retried",
    "Input tokens",
    "Output tokens",
    "Minutes",
    "Cost (CLI estimate)",
  ],
  rows.map((x) => [
    x.purpose,
    x.role,
    x.calls,
    x.retried,
    num(x.inputTokens),
    num(x.outputTokens),
    x.minutes.toFixed(1),
    x.costUsd === null ? "not reported" : `$${x.costUsd.toFixed(2)}`,
  ]),
)}

Usage-limit or CLI stops in the log: ${stops}. Calls stopped by the isolation check: ${isolation}.

**Rough projection for the modernizer and checker only,** at the logged per-call averages: about
${num(projected((x) => x.output) / 1e6)} million output tokens, ${num(projected((x) => x.minutes) / 60)} hours of model time one call at a time, and $${num(projected((x) => x.cost))} at API
prices (the runs use a subscription). The averages come from revising ${firstPass(r.sections).flagged.length} flagged sections, which may
not be typical. Extractor, mutation-test, and GPT usage would come on top.`;
}

function sideBySide(r: ReportInput): string {
  return pickShipped(r.sections, 10, r.seed)
    .map(
      (s) =>
        `### ${reference(s)}\n\n${table(["Original", "Modern"], [[s.original_text, s.modern_text ?? ""]])}`,
    )
    .join("\n\n");
}

export function pilotReport(r: ReportInput): string {
  const counts = statusCounts(r.sections);
  const total = r.sections.length;
  const processed = total - counts.unprocessed;
  const withheld = r.sections.filter((s) => s.status === "withheld");
  const rounds = (cycle: number) =>
    checkerCalls(r.sections, cycle)
      .map(([calls, n]) => `${n} took ${calls}`)
      .join(", ");
  const provisional = counts.agent_verified > 0;
  return `# Pilot report: Matthew Henry's Concise Commentary on ${r.book}

Generated by \`just report\` on ${r.date} from the committed section state. Do not edit by hand.
${
  provisional
    ? `
> **Provisional.** ${counts.agent_verified} sections still wait for a GPT check, so this is not the final report. They
> ship the original text only. After GPT has run, \`just report\` and \`just build\` replace this.
`
    : ""
}
## Go bar

${table(["Item", "Threshold", "Result", "Status"], goBarRows(r))}

## What is not finished

${gaps(r) || "Nothing. Every section has settled."}

## Sections

${table(
  ["Status", "Sections", "Share", "Ships"],
  Object.entries(counts).map(([status, n]) => [
    `\`${status}\``,
    n,
    pct(n, total),
    status === "gpt_verified" ? "modern + original" : "original only",
  ]),
)}

**Checker calls per section.** First cycle: ${rounds(0)}.${rounds(1) ? ` After a GPT flag: ${rounds(1)}.` : ""}

**Withheld:** ${withheld.length} of ${processed} processed sections (${pct(withheld.length, processed)}).
${withheld.map((s) => `\n- ${reference(s)}: ${s.withheld_reason}`).join("")}

## Planted-error test (held-out set)

${mutationSection(r)}

## Where GPT disagreed with Claude

${disagreement(r)}

## Usage

${usage(r)}

## The same-family limitation

The modernizer and the checker are both Claude. They share training, so they can share blind spots,
and their agreement proves less than it sounds. Two things test it from outside. The planted-error
test shows the checker catches known mistakes, but Claude also wrote those mistakes, so it says
little about errors Claude does not think of. GPT is a different model family, which is why only
text that GPT also passed ships. No person has reviewed every section.

${r.notes.trim()}

## Ten sections to read

Picked at random (seed ${r.seed}) from the sections that ship modern text. Optional; about 10 minutes.

${details("Original and modern, side by side", sideBySide(r))}
`;
}

export function datedViews(r: Pick<ReportInput, "book" | "sections" | "date">): string {
  const tagged = r.sections.filter((s) => s.tags.includes("dated_view"));
  return `# Dated views: Matthew Henry's Concise Commentary on ${r.book}

Generated by \`just report\` on ${r.date}. Do not edit by hand.

The checker tagged these ${tagged.length} sections because a view in them may read as dated or harsh today.
Henry's views are kept as he wrote them and are never softened, in the original or the modern text.
The tag is on the whole section. It does not say which sentence prompted it.

${table(
  ["Section", "Status", "Ships"],
  tagged.map((s) => [reference(s), `\`${s.status}\``, ships(s)]),
)}

## Original text

${tagged.map((s) => `### ${reference(s)}\n\n${s.original_text}`).join("\n\n")}
`;
}
