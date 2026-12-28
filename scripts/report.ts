// Writes docs/pilot-report.md and docs/dated-views.md from committed state. No model calls.
// Usage: bun scripts/report.ts [seed]   (the seed picks the ten side-by-side sections)
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readMilestone } from "../src/pipeline/milestone.ts";
import { readItems, readResults } from "../src/pipeline/mutation.ts";
import { ROOT } from "../src/pipeline/roles.ts";
import { bookSections } from "../src/pipeline/store.ts";
import type { CallRecord } from "../src/pipeline/usage-log.ts";
import { datedViews, type GoBar, pilotReport, type ReportInput } from "../src/report/render.ts";
import { sourceWords } from "../src/report/stats.ts";

const BOOK = "John";
const DEFAULT_SEED = 20261228;

const seed = Number(process.argv[2] ?? DEFAULT_SEED);
if (!Number.isInteger(seed)) {
  console.error(`The seed must be a whole number, not "${process.argv[2]}"`);
  process.exit(1);
}

const read = (...path: string[]) => readFileSync(join(ROOT, ...path), "utf8");
const files = (dir: string, ext: string) =>
  readdirSync(join(ROOT, dir))
    .filter((f) => f.endsWith(ext))
    .sort();

const input: ReportInput = {
  book: BOOK,
  sections: bookSections(BOOK).map((l) => l.state),
  milestones: files("milestones", ".json").map((f) => readMilestone(Number.parseInt(f, 10))),
  heldoutItems: readItems("heldout"),
  claudeResults: readResults("heldout", "claude"),
  gptResults: readResults("heldout", "gpt"),
  runs: files("runs", ".jsonl").flatMap((f) =>
    read("runs", f)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CallRecord),
  ),
  sampled: files("samples", ".json")
    .map((f) => (JSON.parse(read("samples", f)) as { sections: string[] }).sections.length)
    .reduce((a, b) => a + b, 0),
  words: sourceWords(BOOK),
  goBar: JSON.parse(read("config", "go-bar.json")) as GoBar,
  notes: read("docs", "pilot-notes.md"),
  seed,
  date: new Date().toISOString().slice(0, 10),
};

writeFileSync(join(ROOT, "docs/pilot-report.md"), pilotReport(input));
writeFileSync(join(ROOT, "docs/dated-views.md"), datedViews(input));
console.log("Wrote docs/pilot-report.md and docs/dated-views.md");
