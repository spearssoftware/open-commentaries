// Scores the mutation test through the local role runner, and compares two verifiers on the
// items whose checker packets were identical for both.
import type { Glossaries } from "../glossary/check.ts";
import { CliError, IsolationError, MalformedOutputError } from "../models/runner.ts";
import {
  claudeResult,
  isCatch,
  itemPacket,
  type MutationResult,
  type MutationSet,
  type MutationType,
  readResults,
  saveResult,
  type testItems,
  type Verifier,
} from "./mutation.ts";
import { acceptRecording } from "./record.ts";
import { runRole } from "./role-runner.ts";
import { ROOT } from "./roles.ts";
import { type CallBase, logFailure, logSuccess, RUNS_DIR } from "./usage-log.ts";

type TestItem = ReturnType<typeof testItems>[number];

export interface RunnerDirs {
  root?: string;
  runsDir?: string;
}

/** Splits stored results into those made from the item's current packet and the stale rest. */
export function splitStale(
  items: TestItem[],
  results: MutationResult[],
  g: Glossaries,
): { fresh: MutationResult[]; stale: string[] } {
  const hashes = new Map(items.map((i) => [i.item, itemPacket(i.section, i.text, g).hash]));
  const fresh = results.filter((r) => hashes.get(r.item) === r.packet_hash);
  const stale = results.filter((r) => hashes.has(r.item) && hashes.get(r.item) !== r.packet_hash);
  return { fresh, stale: stale.map((r) => r.item) };
}

/**
 * Runs the checker role on every item without a current `claude-runner` result and saves each
 * result; a stored result made from an older packet is scored again and overwritten. Returns the
 * exit code: 0 when the pass finished (items that stayed malformed are left unscored), 2 when the
 * CLI failed and a rerun resumes, 3 when the isolation check failed.
 */
export async function scoreWithRunner(
  set: MutationSet,
  items: TestItem[],
  g: Glossaries,
  { root = ROOT, runsDir = RUNS_DIR }: RunnerDirs = {},
): Promise<number> {
  const { fresh } = splitStale(items, readResults(set, "claude-runner", root), g);
  const done = new Set(fresh.map((r) => r.item));
  for (const i of items.filter((x) => !done.has(x.item))) {
    const packet = itemPacket(i.section, i.text, g);
    const base: CallBase = {
      role: "checker",
      section: i.section.id,
      packet_hash: packet.hash,
      purpose: `mutation:${set}`,
    };
    const started = performance.now();
    const toResult = (output: unknown, roleVersion: string) =>
      claudeResult(i.item, i.type, i.section, i.text, output, g, roleVersion, "claude-runner");
    let run: Awaited<ReturnType<typeof runRole>>;
    try {
      run = await runRole("checker", packet, {
        accept: acceptRecording((output) => void toResult(output, "unused")),
      });
    } catch (error) {
      logFailure(base, started, error, runsDir);
      if (error instanceof IsolationError) {
        console.error(`Stopped at ${i.item}: ${error.message}`);
        console.error("isolation check failed: report to Kevin");
        return 3;
      }
      if (error instanceof CliError) {
        console.error(`Stopped at ${i.item}: ${error.message}\nRerun to resume.`);
        return 2;
      }
      if (!(error instanceof MalformedOutputError)) throw error;
      console.error(`${i.item}: ${error.message}`);
      continue;
    }
    logSuccess(base, started, run, runsDir);
    saveResult(set, toResult(run.output, run.roleVersion), root);
  }
  return 0;
}

export interface Disagreement {
  item: string;
  type: MutationType | null;
  section: string;
  /** Whether each verifier caught the mutation (or, for a control, raised a false positive). */
  a: boolean;
  b: boolean;
}

export interface Comparison {
  paired: number;
  skippedHash: number;
  disagreements: Disagreement[];
  mutations: number;
  caughtA: number;
  caughtB: number;
  controls: number;
  falsePositivesA: number;
  falsePositivesB: number;
}

const flagged = (i: TestItem, r: MutationResult): boolean =>
  i.type === null ? r.flags.length > 0 : isCatch({ type: i.type, idea: i.idea }, r);

export function compareResults(
  items: TestItem[],
  a: MutationResult[],
  b: MutationResult[],
): Comparison {
  const byA = new Map(a.map((r) => [r.item, r]));
  const byB = new Map(b.map((r) => [r.item, r]));
  const c: Comparison = {
    paired: 0,
    skippedHash: 0,
    disagreements: [],
    mutations: 0,
    caughtA: 0,
    caughtB: 0,
    controls: 0,
    falsePositivesA: 0,
    falsePositivesB: 0,
  };
  for (const i of items) {
    const ra = byA.get(i.item);
    const rb = byB.get(i.item);
    if (!ra || !rb) continue;
    if (ra.packet_hash !== rb.packet_hash) {
      c.skippedHash++;
      continue;
    }
    c.paired++;
    const fa = flagged(i, ra);
    const fb = flagged(i, rb);
    if (i.type === null) {
      c.controls++;
      if (fa) c.falsePositivesA++;
      if (fb) c.falsePositivesB++;
    } else {
      c.mutations++;
      if (fa) c.caughtA++;
      if (fb) c.caughtB++;
    }
    if (fa !== fb)
      c.disagreements.push({ item: i.item, type: i.type, section: i.section.id, a: fa, b: fb });
  }
  return c;
}

export function comparisonLines(
  set: MutationSet,
  va: Verifier,
  vb: Verifier,
  c: Comparison,
): string[] {
  const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");
  const lines = [
    `${set} set: ${va} vs ${vb}`,
    `paired items ${c.paired}; skipped (packet hash differs) ${c.skippedHash}; disagreements ${c.disagreements.length}`,
    `caught on the paired mutations: ${va} ${c.caughtA}/${c.mutations}, ${vb} ${c.caughtB}/${c.mutations}`,
    `false positives on the paired controls: ${va} ${c.falsePositivesA}/${c.controls} (${pct(c.falsePositivesA, c.controls)}), ${vb} ${c.falsePositivesB}/${c.controls} (${pct(c.falsePositivesB, c.controls)})`,
  ];
  for (const d of c.disagreements) {
    const word = d.type === null ? "false positive" : "caught";
    lines.push(
      `  ${d.item}  ${d.type ?? "control"}  ${d.section}  ${va}: ${d.a ? word : "-"}  ${vb}: ${d.b ? word : "-"}`,
    );
  }
  return lines;
}
