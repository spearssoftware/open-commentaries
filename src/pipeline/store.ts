// Finds, reads, and writes one section's state file by id.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../ingest/ingest.ts";
import type { SectionState } from "../types.ts";
import { validateSection } from "../validate.ts";
import { invariantProblems } from "./invariants.ts";

export interface Located {
  path: string;
  state: SectionState;
}

/** Accepts a full id (`matthew-henry-concise:John.1.1-John.1.5`) or the part after the colon. */
export function locate(id: string, dataDir = DATA_DIR): Located {
  const short = id.includes(":") ? id.slice(id.indexOf(":") + 1) : id;
  const book = short.split(".")[0] ?? "";
  const dir = join(dataDir, book);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const path = join(dir, f);
    const state = JSON.parse(readFileSync(path, "utf8")) as SectionState;
    if (state.id === id || state.id.endsWith(`:${short}`)) return { path, state };
  }
  throw new Error(`No section ${id} in ${dir}`);
}

export function bookSections(book: string, dataDir = DATA_DIR): Located[] {
  const dir = join(dataDir, book);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const path = join(dir, f);
      return { path, state: JSON.parse(readFileSync(path, "utf8")) as SectionState };
    });
}

/** Validates, then writes in the same format ingest uses. */
export function save({ path, state }: Located): void {
  const problems = [...validateSection(state), ...invariantProblems(state)];
  if (problems.length) throw new Error(`Invalid state for ${state.id}:\n${problems.join("\n")}`);
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

/** Chapters a section touches, for filters like `just status John 1-3`. */
export function inChapters(s: SectionState, chapters: Set<number> | null): boolean {
  return !chapters || chapters.has(s.chapter);
}

export function parseChapters(arg: string | undefined): Set<number> | null {
  if (!arg) return null;
  const out = new Set<number>();
  for (const part of arg.split(",")) {
    const [a, b] = part.split("-").map(Number);
    if (!a || Number.isNaN(a)) throw new Error(`Bad chapter list: ${arg}`);
    for (let c = a; c <= (b ?? a); c++) out.add(c);
  }
  return out;
}
