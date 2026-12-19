// Runs the Claude roles through the isolated local runner: one step (`call`), the per-section
// loop over a book (`run`), and the sample re-check (`recheck`). Usage: bun scripts/run.ts <command>
// [args] [--data dir] [--runs dir] [--samples dir] [--repo dir] [--no-commit]; see the justfile.
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Glossaries } from "../src/glossary/check.ts";
import { CliError, IsolationError, MalformedOutputError } from "../src/models/runner.ts";
import {
  buildPacket,
  openExternal,
  PACKET_ROLES,
  type PacketRole,
} from "../src/pipeline/packet.ts";
import { acceptRecording } from "../src/pipeline/record.ts";
import { runRole } from "../src/pipeline/role-runner.ts";
import { ROOT, roleVersions } from "../src/pipeline/roles.ts";
import {
  glossariesOrDie,
  glossaryHash,
  RECORDERS,
  recordContext,
  staleReason,
} from "../src/pipeline/run.ts";
import { sampleSections } from "../src/pipeline/sample.ts";
import {
  type Limits,
  loadLimits,
  nextStep,
  pipelineError,
  reset,
  settle,
} from "../src/pipeline/settle.ts";
import {
  bookSections,
  inChapters,
  type Located,
  locate,
  parseChapters,
  save,
} from "../src/pipeline/store.ts";
import { type CallBase, logFailure, logSuccess, RUNS_DIR } from "../src/pipeline/usage-log.ts";
import type { SectionState } from "../src/types.ts";

/** Pipeline errors in a row after which the run stops: the CLI or the logs need a look. */
const MAX_PIPELINE_ERRORS_IN_A_ROW = 3;

/**
 * The most steps one section can take before it must settle: two extractions, a draft and a check
 * per round (with extra drafts that fail code checks), and the resets and settle at the ends. A
 * section past this is a bug in the loop, not something to retry.
 */
export const maxSteps = (limits: Limits): number =>
  2 + limits.checkerRounds * (limits.codeBlockedInARow + 1) + 2;

class LoopError extends Error {
  override name = "LoopError";
}

interface Env {
  dataDir?: string;
  runsDir: string;
  samplesDir?: string;
  /** The repository that git commands and the guard paths refer to. */
  repo: string;
  commit: boolean;
  /** The files this run wrote: the only paths a progress commit stages. */
  touched: Set<string>;
  /** The overrides this run was given, as the flags that repeat them. */
  flags: string[];
  glossaries: Glossaries;
}

type StepRole = keyof typeof RECORDERS;

const STEP_ROLES = { extract: "extractor", modernize: "modernizer", check: "checker" } as const;

interface StepResult {
  message: string;
  pipelineError: boolean;
}

/** Saves a section and remembers its file for the next progress commit. */
function saveSection(env: Env, located: Located): void {
  save(located);
  env.touched.add(located.path);
}

/**
 * One role call on one section: build the packet, run the role with the recorder as the accept
 * hook, log the call, then record on the real state and save. Output that stays malformed after
 * the runner's retries makes the section a pipeline error. CLI and isolation failures are logged
 * and rethrown, and so is any error that is not about the reply itself.
 */
async function callRole(env: Env, located: Located, which: StepRole): Promise<StepResult> {
  const s = located.state;
  const recorder = RECORDERS[which];
  const packet = buildPacket(s, which, env.glossaries);
  const base: CallBase = {
    role: which,
    section: s.id,
    packet_hash: packet.hash,
    purpose: "loop",
  };
  const started = performance.now();
  let result: Awaited<ReturnType<typeof runRole>>;
  try {
    result = await runRole(recorder.role, packet, {
      accept: acceptRecording((output) =>
        recorder.fn(structuredClone(s), output, recordContext(recorder.role, env.glossaries)),
      ),
    });
  } catch (error) {
    env.touched.add(logFailure(base, started, error, env.runsDir));
    if (!(error instanceof MalformedOutputError)) throw error;
    pipelineError(s, `${which} output malformed after retries: ${error.message}`);
    saveSection(env, located);
    return { message: `pipeline error: ${error.message}`, pipelineError: true };
  }
  env.touched.add(logSuccess(base, started, result, env.runsDir));
  const message = recorder.fn(
    s,
    result.output,
    recordContext(recorder.role, env.glossaries, {
      roleVersion: result.roleVersion,
      model: result.model,
    }),
  );
  saveSection(env, located);
  return { message, pipelineError: false };
}

function git(repo: string, ...args: string[]): { ok: boolean; out: string } {
  const r = Bun.spawnSync(["git", "-C", repo, ...args]);
  return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
}

/** The paths whose uncommitted changes would make a run's results hard to trust or attribute. */
const GUARDED_PATHS = [".claude/agents", "glossary", "config", "prompts"];

/** The reasons a committing run must not start, or null. */
function refusal(repo: string): string | null {
  const branch = git(repo, "branch", "--show-current").out;
  if (!branch) return "refusing to run on a detached HEAD; switch to a feature branch first";
  if (branch === "main" || branch === "master")
    return `refusing to run on ${branch}; switch to a feature branch first`;
  const dirty = git(repo, "status", "--porcelain", "--", ...GUARDED_PATHS).out;
  if (dirty)
    return `role files, glossaries, config or prompts have uncommitted changes; commit or revert them first:\n${dirty}`;
  return null;
}

/** Commits only the files this run wrote, whatever else under data, runs or samples is dirty. */
function commitProgress(env: Env, subject: string): void {
  if (!env.commit) return;
  const paths = [...env.touched].filter((p) => existsSync(p));
  if (!paths.length) return;
  if (!git(env.repo, "add", "--", ...paths).ok) throw new Error("git add failed");
  if (git(env.repo, "diff", "--cached", "--quiet", "--", ...paths).ok) return;
  const dir = mkdtempSync(join(tmpdir(), "oc-commit-"));
  const file = join(dir, "message.txt");
  try {
    writeFileSync(file, `${subject}\n`);
    const r = git(env.repo, "commit", "-q", "-F", file, "--", ...paths);
    if (!r.ok) throw new Error(`git commit failed: ${r.out}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const shellWord = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** The `just` command that repeats this run, overrides included. */
function resumeCommand(env: Env, command: string, ...args: string[]): string {
  return ["just", command, ...args, ...env.flags].map(shellWord).join(" ");
}

const shortId = (s: SectionState): string => s.id.slice(s.id.indexOf(":") + 1);

type Outcome =
  | "agent_verified"
  | "gpt_verified"
  | "withheld"
  | "cannot_modernize"
  | "pipeline_error"
  | "needs_kevin";

function outcomeOfSection(s: SectionState): Outcome {
  if (s.tags.includes("pipeline_error")) return "pipeline_error";
  if (s.status === "withheld")
    return s.withheld_reason?.startsWith("modernizer:") ? "cannot_modernize" : "withheld";
  if (s.status === "agent_verified" || s.status === "gpt_verified") return s.status;
  throw new LoopError(`${s.id} stopped at status ${s.status}`);
}

/**
 * Whether a fresh extraction would renumber ideas that open outside flags refer to; if so the
 * section is left for Kevin and the reason is printed.
 */
function resetNeedsKevin(s: SectionState, from: "extract" | "modernize"): boolean {
  if (from !== "extract" || !openExternal(s).length) return false;
  console.log(
    `${shortId(s)}: needs Kevin: its GPT flags reference idea numbers a fresh extraction would change`,
  );
  return true;
}

/** Runs one section until it needs nothing from this loop; null when there was nothing to do. */
async function runSection(env: Env, located: Located): Promise<Outcome | null> {
  const s = located.state;
  const limits = loadLimits();
  let worked = false;
  if (nextStep(s) !== "done") {
    const stale = staleReason(s, roleVersions(), glossaryHash(env.glossaries));
    if (stale) {
      const from = /(^|; )extractor /.test(stale) ? "extract" : "modernize";
      if (resetNeedsKevin(s, from)) return "needs_kevin";
      reset(s, from);
      saveSection(env, located);
      worked = true;
    }
  }
  const cap = maxSteps(limits);
  for (let steps = 1; ; steps++) {
    const step = nextStep(s);
    if (step === "done" || step === "await_gpt" || step === "withheld") break;
    if (steps > cap) throw new LoopError(`${s.id}: more than ${cap} steps without settling`);
    const before = JSON.stringify(s);
    if (step === "settle") {
      settle(s, limits, new Date().toISOString());
      saveSection(env, located);
    } else {
      await callRole(env, located, STEP_ROLES[step]);
    }
    worked = true;
    if (JSON.stringify(s) === before)
      throw new LoopError(`${s.id}: step "${step}" left the state unchanged`);
  }
  return worked ? outcomeOfSection(s) : null;
}

async function runCommand(env: Env, book: string, chapterArg: string): Promise<number> {
  const chapters = parseChapters(chapterArg);
  const all = bookSections(book, env.dataDir).filter((l) => inChapters(l.state, chapters));
  const counts: Partial<Record<Outcome | "unchanged", number>> = {};
  const count = (key: Outcome | "unchanged") => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const errored: Located[] = [];
  for (const located of all.filter((l) => l.state.tags.includes("pipeline_error"))) {
    const from = located.state.extractions.length < 2 ? "extract" : "modernize";
    if (resetNeedsKevin(located.state, from)) {
      count("needs_kevin");
      continue;
    }
    reset(located.state, from);
    saveSection(env, located);
    errored.push(located);
  }
  const skipped = (l: Located) => l.state.tags.includes("pipeline_error");
  const ordered = [...errored, ...all.filter((l) => !errored.includes(l) && !skipped(l))];
  const resume = resumeCommand(env, "run", book, chapterArg);
  let errorsInARow = 0;
  for (const located of ordered) {
    try {
      const outcome = await runSection(env, located);
      count(outcome ?? "unchanged");
      if (outcome) commitProgress(env, `Settle ${shortId(located.state)}: ${outcome}`);
      if (outcome) errorsInARow = outcome === "pipeline_error" ? errorsInARow + 1 : 0;
    } catch (error) {
      return stop(env, error, located, resume);
    }
    if (errorsInARow >= MAX_PIPELINE_ERRORS_IN_A_ROW) {
      console.error(
        `${MAX_PIPELINE_ERRORS_IN_A_ROW} sections in a row failed: check the CLI and logs, then rerun to resume:\n  ${resume}`,
      );
      return 2;
    }
  }
  console.log(
    `${book} ${chapterArg}: ${ordered.length} sections; ${
      Object.entries(counts)
        .map(([k, n]) => `${k} ${n}`)
        .join(", ") || "nothing to do"
    }`,
  );
  return 0;
}

/**
 * Picks the exit code for a failure and prints its message before anything else, then saves and
 * commits what exists. A save or commit that fails is reported but never changes the exit code.
 */
function stop(env: Env, error: unknown, located: Located | null, resume: string): number {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  if (!(error instanceof CliError || error instanceof IsolationError)) return 1;
  const isolation = error instanceof IsolationError;
  console.error(
    isolation
      ? "isolation check failed: report to Kevin"
      : `stopped; rerun to resume from the saved state:\n  ${resume}`,
  );
  try {
    if (located) saveSection(env, located);
    commitProgress(env, `Pause at ${located ? shortId(located.state) : "start"}: ${error.name}`);
  } catch (commitError) {
    console.error(
      `could not save or commit progress: ${commitError instanceof Error ? commitError.message : String(commitError)}`,
    );
  }
  return isolation ? 3 : 2;
}

async function callCommand(env: Env, id: string, which: string): Promise<number> {
  if (!PACKET_ROLES.includes(which as PacketRole))
    throw new Error(`role must be one of ${PACKET_ROLES.join(", ")}`);
  const located = locate(id, env.dataDir);
  const step = nextStep(located.state);
  const expected =
    which === "recheck"
      ? located.state.status === "agent_verified"
      : STEP_ROLES[step as keyof typeof STEP_ROLES] === which;
  if (!expected) {
    throw new Error(
      `${located.state.id}: next step is ${step}, so ${which} is not the role to call (use extractor for extract, modernizer for modernize, checker for check, or recheck on an agent_verified section)`,
    );
  }
  try {
    const result = await callRole(env, located, which as StepRole);
    console.log(`${located.state.id}: ${result.message}`);
    return 0;
  } catch (error) {
    return stop(env, error, located, resumeCommand(env, "call", id, which));
  }
}

/** What happened to one sampled section: a verdict, a pipeline error, or why it was skipped. */
type RecheckResult = "pass" | "flags" | "pipeline_error" | `skipped: ${string}`;

interface StoredSample {
  picked: string[];
  from: number;
  percent: number;
  results: Record<string, RecheckResult>;
}

function readSample(file: string): StoredSample {
  const { sections, from, percent, results } = JSON.parse(readFileSync(file, "utf8")) as {
    sections: string[];
    from: number;
    percent: number;
    results?: Record<string, RecheckResult>;
  };
  return { picked: sections, from, percent, results: results ?? {} };
}

/** Records the outcomes in the sample file, replacing the file in one step. */
function writeResults(file: string, results: Record<string, RecheckResult>): void {
  const stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ ...stored, results }, null, 2)}\n`);
  renameSync(temp, file);
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

async function recheckCommand(
  env: Env,
  [book, chapterArg, percent, seed]: [string, string, number, number],
): Promise<number> {
  if (!(percent > 0 && percent <= 100) || !Number.isInteger(seed))
    throw new Error("percent must be 1–100 and seed an integer");
  // A resumed re-check reuses the sample it wrote: resampling would pick from a set the first
  // run already changed.
  const samplesDir = env.samplesDir ?? join(env.repo, "samples");
  const sampleFile = join(samplesDir, `${book}-${chapterArg}-${seed}.json`);
  const resuming = existsSync(sampleFile);
  if (resuming) {
    const stored = readSample(sampleFile).percent;
    if (stored !== percent) {
      throw new Error(
        `${sampleFile} was drawn at ${stored} percent, not ${percent}; rerun with ${stored} or pick a new seed`,
      );
    }
  }
  env.touched.add(sampleFile);
  const { picked, from } = resuming
    ? readSample(sampleFile)
    : sampleSections(book, chapterArg, percent, seed, env.dataDir, samplesDir);
  const results = resuming ? readSample(sampleFile).results : {};
  console.log(`${picked.length} of ${from} agent_verified sections (seed ${seed}), re-checking:`);
  for (const id of picked) {
    const located = locate(id, env.dataDir);
    if (id in results) {
      // A run that died before committing left this section's file uncommitted.
      env.touched.add(located.path);
      console.log(`  ${shortId(located.state)}: already re-checked`);
      continue;
    }
    if (located.state.status !== "agent_verified") {
      results[id] = `skipped: status is ${located.state.status}`;
      writeResults(sampleFile, results);
      console.log(`  ${shortId(located.state)}: skipped, status is now ${located.state.status}`);
      continue;
    }
    try {
      const result = await callRole(env, located, "recheck");
      results[id] = result.pipelineError
        ? "pipeline_error"
        : located.state.status === "agent_verified"
          ? "pass"
          : "flags";
      writeResults(sampleFile, results);
      console.log(`  ${shortId(located.state)}: ${result.message}`);
    } catch (error) {
      return stop(
        env,
        error,
        located,
        resumeCommand(env, "recheck", book, chapterArg, String(percent), String(seed)),
      );
    }
  }
  const outcomes = Object.values(results);
  const disagreements = outcomes.filter((r) => r === "flags").length;
  const errors = outcomes.filter((r) => r === "pipeline_error").length;
  const skips = outcomes.filter((r) => r.startsWith("skipped")).length;
  const checked = outcomes.filter((r) => r === "pass" || r === "flags").length;
  commitProgress(
    env,
    `Re-check ${book} ${chapterArg}: ${disagreements} of ${checked} disagree${
      errors ? `, ${plural(errors, "pipeline error")}` : ""
    }${skips ? `, ${plural(skips, "skip")}` : ""}`,
  );
  console.log(
    `${disagreements} of ${checked} re-checked sections disagree${disagreements ? `; send them back with \`just run ${book} ${chapterArg}\`` : ""}`,
  );
  if (errors)
    console.log(`${plural(errors, "pipeline error")}: \`just run\` resets and reruns them`);
  if (skips) console.log(`${plural(skips, "section")} skipped, no longer agent_verified`);
  return 0;
}

/** Runs a command and returns the process exit code: 0 done, 1 error, 2 CLI stop, 3 isolation. */
export async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      data: { type: "string" },
      runs: { type: "string" },
      samples: { type: "string" },
      repo: { type: "string" },
      "no-commit": { type: "boolean" },
    },
  });
  const [command, ...rest] = positionals;
  const need = (i: number, name: string): string => rest[i] ?? fail(`missing <${name}>`);
  try {
    const env: Env = {
      dataDir: values.data,
      runsDir: values.runs ?? RUNS_DIR,
      samplesDir: values.samples,
      repo: values.repo ?? ROOT,
      commit: !values["no-commit"],
      touched: new Set(),
      flags: [
        ...(values.data ? ["--data", values.data] : []),
        ...(values.runs ? ["--runs", values.runs] : []),
        ...(values.samples ? ["--samples", values.samples] : []),
        ...(values.repo ? ["--repo", values.repo] : []),
        ...(values["no-commit"] ? ["--no-commit"] : []),
      ],
      glossaries: glossariesOrDie(),
    };
    const refused = env.commit ? refusal(env.repo) : null;
    if (refused) throw new Error(refused);
    switch (command) {
      case "call":
        return await callCommand(env, need(0, "id"), need(1, "role"));
      case "run":
        return await runCommand(env, need(0, "book"), need(1, "chapters"));
      case "recheck":
        return await recheckCommand(env, [
          need(0, "book"),
          need(1, "chapters"),
          Number(need(2, "percent")),
          Number(need(3, "seed")),
        ]);
      default:
        throw new Error(
          "commands: call <id> <role>, run <book> <chapters>, recheck <book> <chapters> <percent> <seed>",
        );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function fail(message: string): never {
  throw new Error(message);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
