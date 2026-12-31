// The numbers behind the pilot report (spec "Go bar for John"), computed from committed data only.
import { join } from "node:path";
import { BOOKS, NT_START } from "../bible/books.ts";
import {
  MUTATION_TYPES,
  type MutationItem,
  type MutationResult,
  type Score,
  score,
} from "../pipeline/mutation.ts";
import { mulberry32 } from "../pipeline/sample.ts";
import type { CallRecord } from "../pipeline/usage-log.ts";
import { SOURCES_DIR } from "../sources/manifest.ts";
import { readMhccConf } from "../sources/mhcc.ts";
import { ZComTestament } from "../sources/sword.ts";
import { kjvVersification } from "../sources/usfm.ts";
import type { Flag, SectionState, Status } from "../types.ts";
import { STATUSES } from "../types.ts";

export const shortId = (id: string) => id.slice(id.indexOf(":") + 1);

export function countBy<T>(items: T[], key: (item: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(key(i), (counts.get(key(i)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export const statusCounts = (sections: SectionState[]): Record<Status, number> =>
  Object.fromEntries(
    STATUSES.map((status) => [status, sections.filter((s) => s.status === status).length]),
  ) as Record<Status, number>;

/**
 * Scores every recorded result of a set, whatever the sections' status is now. A section that GPT
 * later flagged or that was withheld still counts as the control it was when it was scored.
 */
export function recordedScore(items: MutationItem[], results: MutationResult[]): Score {
  return score(
    [
      ...items,
      ...results.filter((r) => r.type === null).map((r) => ({ item: r.item, type: null, idea: 0 })),
    ],
    results,
  );
}

export const typesBelow = (s: Score, min: number): string[] =>
  MUTATION_TYPES.filter((t) => {
    const r = s.perType[t];
    return !r || r.caught / r.items < min;
  });

export interface FirstPass {
  checked: number;
  flagged: SectionState[];
}

/** Sections GPT has checked, and those its first pass flagged. */
export function firstPass(sections: SectionState[]): FirstPass {
  const checked = sections.filter((s) => s.gpt.length);
  return { checked: checked.length, flagged: checked.filter((s) => s.gpt[0]?.verdict === "flags") };
}

/** P(X <= k) for X ~ Binomial(n, p). */
function binomialCdf(k: number, n: number, p: number): number {
  let logTerm = n * Math.log1p(-p);
  let sum = Math.exp(logTerm);
  for (let i = 1; i <= k; i++) {
    logTerm += Math.log((n - i + 1) / i) + Math.log(p) - Math.log1p(-p);
    sum += Math.exp(logTerm);
  }
  return sum;
}

/** One-sided 95% upper bound on a rate after k events in n trials (Clopper-Pearson). */
export function upperBound95(k: number, n: number): number {
  if (k >= n) return 1;
  let [lo, hi] = [k / n, 1];
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (binomialCdf(k, n, mid) > 0.05) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function rechecks(sections: SectionState[]): { checked: number; disagreed: number } {
  const rounds = sections.flatMap((s) => s.rounds.filter((r) => r.kind === "recheck" && r.check));
  return {
    checked: rounds.length,
    disagreed: rounds.filter((r) => r.check?.verdict === "flags").length,
  };
}

/** How many checker calls each section took in one cycle, as [calls, sections] pairs. */
export function checkerCalls(sections: SectionState[], cycle: number): [number, number][] {
  const counts = new Map<number, number>();
  for (const s of sections) {
    const rounds = s.rounds.filter((r) => r.cycle === cycle && r.kind === "draft");
    if (!rounds.length) continue;
    const calls = rounds.filter((r) => r.check).length;
    counts.set(calls, (counts.get(calls) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => a[0] - b[0]);
}

/** Sections that passed a Claude re-check before GPT saw them, and how many of those GPT then flagged. */
export function recheckedBeforeGpt(sections: SectionState[]): { passed: number; flagged: number } {
  const passed = sections.filter(
    (s) =>
      s.gpt.length &&
      s.rounds.some((r) => r.cycle === 0 && r.kind === "recheck" && r.check?.verdict === "pass"),
  );
  return { passed: passed.length, flagged: firstPass(passed).flagged.length };
}

export interface Withdrawn {
  section: string;
  flag: Flag;
}
export const withdrawnFlags = (sections: SectionState[]): Withdrawn[] =>
  sections.flatMap((s) =>
    s.rounds.flatMap((r) =>
      (r.check?.flags ?? [])
        .filter((f) => f.status === "withdrawn_after_note")
        .map((flag) => ({ section: s.id, flag })),
    ),
  );

export interface CallCounts {
  extractor: number;
  modernizer: number;
  checker: number;
  gpt: number;
}

/**
 * Calls whose results are still in section state. Retries, and rounds a reset cleared, are not
 * there, so these are minimums. GPT makes two calls per pass: extract, then verify.
 */
export function stateCalls(sections: SectionState[]): CallCounts {
  const rounds = sections.flatMap((s) => s.rounds);
  return {
    extractor: sections.flatMap((s) => s.extractions.filter((e) => e.by !== "gpt")).length,
    modernizer: rounds.filter((r) => r.kind === "draft").length,
    checker: rounds.filter((r) => r.check).length,
    gpt: 2 * sections.flatMap((s) => s.gpt).length,
  };
}

export interface UsageRow {
  purpose: string;
  role: string;
  calls: number;
  retried: number;
  stopped: number;
  isolationFailures: number;
  outputTokens: number;
  inputTokens: number;
  costUsd: number | null;
  minutes: number;
}

/** Logged usage by purpose and role. Input tokens include cached ones. */
export function usageRows(runs: CallRecord[]): UsageRow[] {
  const groups = new Map<string, CallRecord[]>();
  for (const r of runs) {
    const key = `${r.purpose}\t${r.role}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups].map(([key, calls]) => {
    const [purpose = "", role = ""] = key.split("\t");
    const total = (pick: (c: CallRecord) => number | null | undefined) =>
      calls.reduce((n, c) => n + (pick(c) ?? 0), 0);
    const priced = calls.every((c) => typeof c.usage?.costUsd === "number");
    return {
      purpose,
      role,
      calls: calls.length,
      retried: calls.filter((c) => (c.attempts ?? 1) > 1).length,
      stopped: calls.filter((c) => c.outcome === "cli_error" || c.outcome === "timeout").length,
      isolationFailures: calls.filter((c) => c.outcome === "isolation_error").length,
      outputTokens: total((c) => c.usage?.outputTokens),
      inputTokens: total(
        (c) =>
          (c.usage?.inputTokens ?? 0) +
          (c.usage?.cachedInputTokens ?? 0) +
          (c.usage?.cacheCreationInputTokens ?? 0),
      ),
      costUsd: priced ? total((c) => c.usage?.costUsd ?? 0) : null,
      minutes: total((c) => c.durationMs) / 60000,
    };
  });
}

/** A seeded pick of sections that ship modern text, in book order. */
export function pickShipped(sections: SectionState[], count: number, seed: number): SectionState[] {
  const rand = mulberry32(seed);
  return sections
    .filter((s) => s.status === "gpt_verified")
    .map((s) => ({ s, order: rand() }))
    .sort((a, b) => a.order - b.order)
    .slice(0, count)
    .map(({ s }) => s)
    .sort((a, b) => a.seq - b.seq);
}

const words = (raw: string) =>
  raw
    .replace(/<[^>]+>/g, " ")
    .split(/\s+/)
    .filter(Boolean).length;

/** Words in the source module, markup removed: one book, and the whole commentary. */
export function sourceWords(book: string): { book: number; all: number } {
  const dataPath = join(SOURCES_DIR, "mhcc", readMhccConf().DataPath ?? "");
  const testaments = [
    ["ot", BOOKS.slice(0, NT_START)],
    ["nt", BOOKS.slice(NT_START)],
  ] as const;
  const out = { book: 0, all: 0 };
  for (const [name, books] of testaments) {
    const ids = new Set(books.map((b) => b.osis));
    const versification = kjvVersification().filter((b) => ids.has(b.osis));
    const testament = new ZComTestament(dataPath, name, versification);
    for (const { osis } of books) {
      const n = testament.sections(osis).reduce((sum, e) => sum + words(e.raw), 0);
      out.all += n;
      if (osis === book) out.book = n;
    }
  }
  if (!out.book) throw new Error(`No text for ${book} in the source module`);
  return out;
}
