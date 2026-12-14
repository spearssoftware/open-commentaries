// The settle rules (spec step 8), what each section needs next, and the reset and
// pipeline-error transitions.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SectionState } from "../types.ts";
import { blockingFailures } from "./checks.ts";
import { cycleRounds, isBlocking, openExternal } from "./packet.ts";
import { ROOT } from "./roles.ts";
import { sha256 } from "./text.ts";

export interface Limits {
  /** Checker calls per cycle: round 0 plus 4 revisions. */
  checkerRounds: number;
  /** Modernizer outputs in a row that fail a blocking code check before the section is withheld. */
  codeBlockedInARow: number;
}

export function loadLimits(root = ROOT): Limits {
  const bar = JSON.parse(readFileSync(join(root, "config/go-bar.json"), "utf8")) as {
    checker_rounds_max: number;
  };
  return { checkerRounds: bar.checker_rounds_max, codeBlockedInARow: 3 };
}

export type Next = "extract" | "modernize" | "check" | "settle" | "done" | "await_gpt" | "withheld";

/** What the driver should do next for this section. */
export function nextStep(s: SectionState): Next {
  if (s.status === "withheld") return "withheld";
  if (s.status === "gpt_verified") return "done";
  if (s.status === "agent_verified") return "await_gpt";
  if (s.extractions.length < 2) return "extract";
  const last = cycleRounds(s).at(-1);
  if (!last) return "modernize";
  if (!last.check)
    return blockingFailures(s.code_checks).length ? settleOr("modernize", s) : "check";
  return last.check.verdict === "pass" ? "settle" : settleOr("modernize", s);
}

const settleOr = (step: Next, s: SectionState): Next =>
  overLimit(s, loadLimitsCached()) ? "settle" : step;

let cachedLimits: Limits | undefined;
const loadLimitsCached = () => {
  cachedLimits ??= loadLimits();
  return cachedLimits;
};

function overLimit(s: SectionState, limits: Limits): string | null {
  const rounds = cycleRounds(s);
  const checked = rounds.filter((r) => r.check).length;
  if (checked >= limits.checkerRounds && rounds.at(-1)?.check?.verdict !== "pass") {
    return `round limit reached (${checked} checks)`;
  }
  let blockedRun = 0;
  for (const r of [...rounds].reverse()) {
    if (r.check) break;
    blockedRun++;
  }
  // The newest round's code checks are in s.code_checks; older unchecked rounds failed them too,
  // or the checker would have run.
  if (blockedRun >= limits.codeBlockedInARow && blockingFailures(s.code_checks).length) {
    return `${blockedRun} drafts in a row failed blocking code checks`;
  }
  return null;
}

export interface SettleResult {
  status: SectionState["status"];
  message: string;
}

export function settle(s: SectionState, limits: Limits, now: string): SettleResult {
  if (s.status === "withheld" || s.status === "agent_verified" || s.status === "gpt_verified") {
    return { status: s.status, message: `already ${s.status}` };
  }
  const last = cycleRounds(s).at(-1);
  const unruled = s.ideas.filter((i) => i.disputed && !i.ruling).map((i) => i.n);
  if (
    last?.check?.verdict === "pass" &&
    !blockingFailures(s.code_checks).length &&
    unruled.length === 0
  ) {
    s.status = "agent_verified";
    s.withheld_reason = null;
    s.modern_heading = last.modern_heading;
    s.modern_text = last.modern_text;
    s.text_hash = sha256(last.modern_text);
    s.ai_modernized = true;
    s.provenance.generated_at = now;
    const external = openExternal(s).length;
    return {
      status: s.status,
      message: `agent_verified${external ? `; ${external} outside flag(s) stay open until GPT passes this text` : ""}`,
    };
  }
  const over = overLimit(s, limits);
  if (over) {
    const open = (last?.check?.flags ?? []).filter((f) => f.status === "open" && isBlocking(f));
    withhold(s, `${over}; ${open.length} open flag(s)`);
    return { status: s.status, message: `withheld: ${s.withheld_reason}` };
  }
  return { status: s.status, message: `not settled; next: ${nextStep(s)}` };
}

export function withhold(s: SectionState, reason: string): void {
  s.status = "withheld";
  s.withheld_reason = reason;
  s.modern_heading = null;
  s.modern_text = null;
  s.text_hash = null;
  s.ai_modernized = false;
}

/** A role's output stayed malformed after retries (spec "Malformed output"). */
export function pipelineError(s: SectionState, reason: string): void {
  if (!s.tags.includes("pipeline_error")) s.tags.push("pipeline_error");
  withhold(s, `pipeline error: ${reason}`);
}

/**
 * Clears results so the section runs again: from `modernize` keeps the idea ledger; from
 * `extract` also clears the extractions. GPT history and outside flags are kept, so an open
 * outside flag still has to be fixed by the new text.
 */
export function reset(s: SectionState, from: "extract" | "modernize"): void {
  if (from === "extract") {
    s.extractions = [];
    s.ideas = [];
    s.quotes = s.quotes.filter((q) => q.source === "code");
  } else {
    for (const i of s.ideas) delete i.ruling;
  }
  s.rounds = [];
  s.code_checks = [];
  s.status = "unprocessed";
  s.withheld_reason = null;
  s.modern_heading = null;
  s.modern_text = null;
  s.text_hash = null;
  s.ai_modernized = false;
  s.tags = s.tags.filter((t) => t !== "pipeline_error");
}
