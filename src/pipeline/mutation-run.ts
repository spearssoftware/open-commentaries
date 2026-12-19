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
import { ROLE_EFFORT, runRole } from "./role-runner.ts";
import { ROOT } from "./roles.ts";
import { logCall, outcomeOf, RUNS_DIR } from "./usage-log.ts";

type TestItem = ReturnType<typeof testItems>[number];

export interface RunnerDirs {
  root?: string;
  runsDir?: string;
}

/**
 * Runs the checker role on every item without a `claude-runner` result and saves each result.
 * Returns the exit code: 0 when the pass finished (items that stayed malformed are left
 * unscored), 2 when the CLI failed and a rerun resumes, 3 when the isolation check failed.
 */
export async function scoreWithRunner(
  set: MutationSet,
  items: TestItem[],
  g: Glossaries,
  { root = ROOT, runsDir = RUNS_DIR }: RunnerDirs = {},
): Promise<number> {
  const done = new Set(readResults(set, "claude-runner", root).map((r) => r.item));
  for (const i of items.filter((x) => !done.has(x.item))) {
    const packet = itemPacket(i.section, i.text, g);
    const started = performance.now();
    const logged = (
      fields: Pick<Parameters<typeof logCall>[0], "model" | "usage" | "attempts" | "outcome">,
    ) =>
      logCall(
        {
          ts: new Date().toISOString(),
          role: "checker",
          section: i.section.id,
          packet_hash: packet.hash,
          effort: ROLE_EFFORT,
          durationMs: Math.round(performance.now() - started),
          ...fields,
        },
        runsDir,
      );
    const toResult = (output: unknown, roleVersion: string) =>
      claudeResult(i.item, i.type, i.section, i.text, output, g, roleVersion, "claude-runner");
    try {
      const run = await runRole("checker", packet, {
        accept: (output) => void toResult(output, "unused"),
      });
      saveResult(set, toResult(run.output, run.roleVersion), root);
      logged({ model: run.model, usage: run.usage, attempts: run.attempts, outcome: "ok" });
    } catch (error) {
      logged({ model: null, usage: null, attempts: null, outcome: outcomeOf(error) });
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
    }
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
