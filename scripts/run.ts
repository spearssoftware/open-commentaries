// Runs the Claude roles through the isolated local runner: one step (`call`), the per-section
// loop over a book (`run`), and the sample re-check (`recheck`). Usage: bun scripts/run.ts <command>
// [args] [--data dir] [--runs dir] [--samples dir] [--repo dir] [--no-commit]; see the justfile.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Glossaries } from "../src/glossary/check.ts";
import {
  CliError,
  IsolationError,
  MalformedOutputError,
  type Usage,
} from "../src/models/runner.ts";
import { buildPacket, PACKET_ROLES, type PacketRole } from "../src/pipeline/packet.ts";
import { ROLE_EFFORT, runRole } from "../src/pipeline/role-runner.ts";
import { ROOT, roleVersions } from "../src/pipeline/roles.ts";
import {
  glossariesOrDie,
  glossaryHash,
  RECORDERS,
  recordContext,
  staleReason,
} from "../src/pipeline/run.ts";
import { sampleSections } from "../src/pipeline/sample.ts";
import { loadLimits, nextStep, pipelineError, reset, settle } from "../src/pipeline/settle.ts";
import {
  bookSections,
  inChapters,
  type Located,
  locate,
  parseChapters,
  save,
} from "../src/pipeline/store.ts";
import { logCall, outcomeOf, RUNS_DIR } from "../src/pipeline/usage-log.ts";
import type { SectionState } from "../src/types.ts";

/** A section that never reaches a stopping step is a bug in the loop, not something to retry. */
const MAX_STEPS_PER_SECTION = 20;
const CO_AUTHOR = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";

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

/**
 * One role call on one section: build the packet, run the role with the recorder as the accept
 * hook, then record on the real state and save. Output that stays malformed after the runner's
 * retries makes the section a pipeline error. CLI and isolation failures are logged and rethrown.
 */
async function callRole(env: Env, located: Located, which: StepRole): Promise<StepResult> {
  const s = located.state;
  const recorder = RECORDERS[which];
  const packet = buildPacket(s, which, env.glossaries);
  const started = performance.now();
  const logged = (fields: {
    model: string | null;
    usage: Usage | null;
    attempts: number | null;
    outcome: Parameters<typeof logCall>[0]["outcome"];
  }) =>
    logCall(
      {
        ts: new Date().toISOString(),
        role: which,
        section: s.id,
        packet_hash: packet.hash,
        effort: ROLE_EFFORT,
        durationMs: Math.round(performance.now() - started),
        ...fields,
      },
      env.runsDir,
    );
  try {
    const result = await runRole(recorder.role, packet, {
      accept: (output) =>
        recorder.fn(structuredClone(s), output, recordContext(recorder.role, env.glossaries)),
    });
    const message = recorder.fn(
      s,
      result.output,
      recordContext(recorder.role, env.glossaries, {
        roleVersion: result.roleVersion,
        model: result.model,
      }),
    );
    save(located);
    logged({
      model: result.model,
      usage: result.usage,
      attempts: result.attempts,
      outcome: "ok",
    });
    return { message, pipelineError: false };
  } catch (error) {
    logged({ model: null, usage: null, attempts: null, outcome: outcomeOf(error) });
    if (!(error instanceof MalformedOutputError)) throw error;
    pipelineError(s, `${which} output malformed after retries: ${error.message}`);
    save(located);
    return { message: `pipeline error: ${error.message}`, pipelineError: true };
  }
}

function git(repo: string, ...args: string[]): { ok: boolean; out: string } {
  const r = Bun.spawnSync(["git", "-C", repo, ...args]);
  return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
}

/** The reasons a committing run must not start, or null. */
function refusal(repo: string): string | null {
  const branch = git(repo, "branch", "--show-current").out;
  if (branch === "main" || branch === "master")
    return `refusing to run on ${branch}; switch to a feature branch first`;
  const dirty = git(repo, "status", "--porcelain", "--", ".claude/agents", "glossary").out;
  if (dirty)
    return `role files or glossaries have uncommitted changes; commit or revert them first:\n${dirty}`;
  return null;
}

/** Commits data, runs and samples if anything in them changed. */
function commitProgress(env: Env, subject: string, body = ""): void {
  if (!env.commit) return;
  const paths = ["data", "runs", "samples"].filter((p) => existsSync(join(env.repo, p)));
  if (!git(env.repo, "add", "--", ...paths).ok) throw new Error("git add failed");
  if (git(env.repo, "diff", "--cached", "--quiet", "--", ...paths).ok) return;
  const dir = mkdtempSync(join(tmpdir(), "oc-commit-"));
  const file = join(dir, "message.txt");
  try {
    writeFileSync(file, `${subject}\n\n${body ? `${body}\n\n` : ""}${CO_AUTHOR}\n`);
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
  | "pipeline_error";

function outcomeOfSection(s: SectionState): Outcome {
  if (s.tags.includes("pipeline_error")) return "pipeline_error";
  if (s.status === "withheld")
    return s.withheld_reason?.startsWith("modernizer:") ? "cannot_modernize" : "withheld";
  if (s.status === "agent_verified" || s.status === "gpt_verified") return s.status;
  throw new LoopError(`${s.id} stopped at status ${s.status}`);
}

/** Runs one section until it needs nothing from this loop; null when there was nothing to do. */
async function runSection(env: Env, located: Located): Promise<Outcome | null> {
  const s = located.state;
  let worked = false;
  if (nextStep(s) !== "done") {
    const stale = staleReason(s, roleVersions(), glossaryHash(env.glossaries));
    if (stale) {
      reset(s, /(^|; )extractor /.test(stale) ? "extract" : "modernize");
      save(located);
      worked = true;
    }
  }
  for (let steps = 1; ; steps++) {
    const step = nextStep(s);
    if (step === "done" || step === "await_gpt" || step === "withheld") break;
    if (steps > MAX_STEPS_PER_SECTION)
      throw new LoopError(`${s.id}: more than ${MAX_STEPS_PER_SECTION} steps without settling`);
    const before = JSON.stringify(s);
    if (step === "settle") {
      settle(s, loadLimits(), new Date().toISOString());
      save(located);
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
  const errored = all.filter((l) => l.state.tags.includes("pipeline_error"));
  for (const located of errored) {
    reset(located.state, located.state.extractions.length < 2 ? "extract" : "modernize");
    save(located);
  }
  const ordered = [...errored, ...all.filter((l) => !errored.includes(l))];
  const counts: Partial<Record<Outcome | "unchanged", number>> = {};
  const count = (key: Outcome | "unchanged") => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const resume = resumeCommand(env, "run", book, chapterArg);
  for (const located of ordered) {
    try {
      const outcome = await runSection(env, located);
      count(outcome ?? "unchanged");
      if (outcome) commitProgress(env, `Settle ${shortId(located.state)}: ${outcome}`);
    } catch (error) {
      return stop(env, error, located, resume);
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

/** Saves what exists, commits it, and picks the exit code for a failure that ends the run. */
function stop(env: Env, error: unknown, located: Located | null, resume: string): number {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CliError || error instanceof IsolationError) {
    if (located) save(located);
    commitProgress(
      env,
      `Pause at ${located ? shortId(located.state) : "start"}: ${(error as Error).name}`,
    );
    console.error(message);
    if (error instanceof IsolationError) {
      console.error("isolation check failed: report to Kevin");
      return 3;
    }
    console.error(`stopped; rerun to resume from the saved state:\n  ${resume}`);
    return 2;
  }
  console.error(message);
  return 1;
}

async function callCommand(env: Env, id: string, which: string): Promise<number> {
  if (!PACKET_ROLES.includes(which as PacketRole))
    throw new Error(`role must be one of ${PACKET_ROLES.join(", ")}`);
  const located = locate(id, env.dataDir);
  try {
    const result = await callRole(env, located, which as StepRole);
    console.log(`${located.state.id}: ${result.message}`);
    return 0;
  } catch (error) {
    return stop(env, error, located, resumeCommand(env, "call", id, which));
  }
}

function readSample(file: string): { picked: string[]; from: number } {
  const { sections, from } = JSON.parse(readFileSync(file, "utf8")) as {
    sections: string[];
    from: number;
  };
  return { picked: sections, from };
}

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
  const { picked, from } = existsSync(sampleFile)
    ? readSample(sampleFile)
    : sampleSections(book, chapterArg, percent, seed, env.dataDir, samplesDir);
  console.log(`${picked.length} of ${from} agent_verified sections (seed ${seed}), re-checking:`);
  let disagreements = 0;
  for (const id of picked) {
    const located = locate(id, env.dataDir);
    const last = located.state.rounds.at(-1);
    if (last?.kind === "recheck") {
      if (last.check?.verdict !== "pass") disagreements++;
      console.log(`  ${shortId(located.state)}: already re-checked`);
      continue;
    }
    try {
      const result = await callRole(env, located, "recheck");
      if (located.state.status !== "agent_verified") disagreements++;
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
  commitProgress(
    env,
    `Re-check ${book} ${chapterArg}: ${disagreements} of ${picked.length} disagree`,
  );
  console.log(
    `${disagreements} of ${picked.length} re-checked sections disagree${disagreements ? `; send them back with \`just run ${book} ${chapterArg}\`` : ""}`,
  );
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
