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
import { ROOT } from "./roles.ts";

export const RUNS_DIR = join(ROOT, "runs");

export type CallOutcome = "ok" | "malformed" | "cli_error" | "isolation_error" | "timeout";

export interface CallRecord {
  ts: string;
  role: string;
  section: string;
  packet_hash: string;
  model: string | null;
  effort: string;
  usage: Usage | null;
  durationMs: number;
  attempts: number | null;
  outcome: CallOutcome;
}

export function outcomeOf(error: unknown): CallOutcome {
  if (error instanceof TimeoutError) return "timeout";
  if (error instanceof IsolationError) return "isolation_error";
  if (error instanceof MalformedOutputError) return "malformed";
  if (error instanceof CliError) return "cli_error";
  throw error;
}

/** Appends to `<dir>/<book>.jsonl`; the book is the part of the section id before the first dot. */
export function logCall(record: CallRecord, dir = RUNS_DIR): void {
  const book = record.section.slice(record.section.indexOf(":") + 1).split(".")[0];
  if (!book) throw new Error(`cannot find a book in section id ${record.section}`);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `${book}.jsonl`), `${JSON.stringify(record)}\n`);
}
