// One JSONL line per model call, kept with the section state so the report can total calls,
// tokens, time, and limit stops (spec "Go bar").
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  CliError,
  IsolationError,
  MalformedOutputError,
  TimeoutError,
  type Usage,
} from "../models/runner.ts";
import { ROLE_EFFORT } from "./role-runner.ts";
import { ROOT } from "./roles.ts";

export const RUNS_DIR = join(ROOT, "runs");

export type CallOutcome = "ok" | "malformed" | "cli_error" | "isolation_error" | "timeout";

/** `loop` for scripts/run.ts, `probe` for probe-roles, `mutation:<set>` for mutation scoring. */
export type CallPurpose = "loop" | "probe" | `mutation:${string}`;

export interface CallRecord {
  ts: string;
  role: string;
  section: string;
  packet_hash: string;
  model: string | null;
  effort: string;
  purpose: CallPurpose;
  usage: Usage | null;
  durationMs: number;
  attempts: number | null;
  outcome: CallOutcome;
}

/** Whether the error is one a model call can end in, as opposed to a bug or a config problem. */
export const isCallFailure = (error: unknown): boolean =>
  error instanceof CliError ||
  error instanceof IsolationError ||
  error instanceof MalformedOutputError;

export function outcomeOf(error: unknown): CallOutcome {
  if (error instanceof TimeoutError) return "timeout";
  if (error instanceof IsolationError) return "isolation_error";
  if (error instanceof MalformedOutputError) return "malformed";
  if (error instanceof CliError) return "cli_error";
  throw error;
}

/** The log file for a record: one per book for the loop, one per mutation set, one for probes. */
export function usageFile(record: Pick<CallRecord, "purpose" | "section">): string {
  if (record.purpose === "probe") return "probe.jsonl";
  if (record.purpose.startsWith("mutation:")) {
    return `mutation-${record.purpose.slice("mutation:".length)}.jsonl`;
  }
  const book = record.section.slice(record.section.indexOf(":") + 1).split(".")[0];
  if (!book) throw new Error(`cannot find a book in section id ${record.section}`);
  return `${book}.jsonl`;
}

/** Appends one line to the record's log file under `dir` and returns the file's path. */
export function logCall(record: CallRecord, dir = RUNS_DIR): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, usageFile(record));
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  return file;
}

export type CallBase = Pick<CallRecord, "role" | "section" | "packet_hash" | "purpose">;

function logTimed(
  base: CallBase,
  started: number,
  rest: Pick<CallRecord, "model" | "usage" | "attempts" | "outcome">,
  dir: string,
): string {
  return logCall(
    {
      ts: new Date().toISOString(),
      ...base,
      effort: ROLE_EFFORT,
      durationMs: Math.round(performance.now() - started),
      ...rest,
    },
    dir,
  );
}

/** Logs a call that returned; `started` is the `performance.now()` taken before it. */
export function logSuccess(
  base: CallBase,
  started: number,
  result: { model: string; usage: Usage; attempts: number },
  dir = RUNS_DIR,
): string {
  const { model, usage, attempts } = result;
  return logTimed(base, started, { model, usage, attempts, outcome: "ok" }, dir);
}

/** Logs a failed call, with the usage of its malformed attempts when there is any; rethrows unknown errors. */
export function logFailure(
  base: CallBase,
  started: number,
  error: unknown,
  dir = RUNS_DIR,
): string {
  const usage = error instanceof MalformedOutputError ? error.usage : null;
  return logTimed(
    base,
    started,
    { model: null, usage, attempts: null, outcome: outcomeOf(error) },
    dir,
  );
}
