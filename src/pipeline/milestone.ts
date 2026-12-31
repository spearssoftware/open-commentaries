// Milestone files (spec "Milestones and the GPT cross-check"): which sections a milestone covers,
// the commit it was cut from, and a summary of GPT's results once the laptop session has run.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SectionState } from "../types.ts";
import { ROOT } from "./roles.ts";

export interface GptSummary {
  model: string;
  date: string;
  checked: number;
  passed: number;
  flagged: number;
  withheld: number;
  /** Sections whose first-ever GPT pass flagged them: possible Claude checker misses. */
  first_pass_flags: number;
  errors: { section: string; error: string }[];
}

export interface Milestone {
  milestone: number;
  book: string;
  chapters: string;
  final: boolean;
  sections: string[];
  commit: string;
  ready_at: string;
  gpt: GptSummary | null;
}

export const milestonePath = (n: number, root = ROOT) => join(root, "milestones", `${n}.json`);

export function readMilestone(n: number, root = ROOT): Milestone {
  const path = milestonePath(n, root);
  if (!existsSync(path)) throw new Error(`No milestone ${n}; run \`just milestone-ready\` first`);
  return JSON.parse(readFileSync(path, "utf8")) as Milestone;
}

export function writeMilestone(m: Milestone, root = ROOT): void {
  mkdirSync(join(root, "milestones"), { recursive: true });
  writeFileSync(milestonePath(m.milestone, root), `${JSON.stringify(m, null, 2)}\n`);
}

const SETTLED = new Set(["agent_verified", "gpt_verified", "withheld"]);

/** Sections that keep a batch from its milestone: anything still in the loop. */
export function notReady(sections: SectionState[]): string[] {
  return sections.filter((s) => !SETTLED.has(s.status)).map((s) => `${s.id} (${s.status})`);
}

/**
 * Sections GPT must check. Every GPT result moves a section out of agent_verified, so the status
 * alone decides, even when a flagged text came back unchanged.
 */
export function needsGpt(s: SectionState): boolean {
  return s.status === "agent_verified";
}
