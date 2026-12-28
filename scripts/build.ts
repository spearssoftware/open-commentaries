// Builds dist/ from every book's section state and validates it. Usage: bun scripts/build.ts
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../src/ingest/ingest.ts";
import { ROOT } from "../src/pipeline/roles.ts";
import { bookSections } from "../src/pipeline/store.ts";
import { buildDist, coverageOf } from "../src/release/build.ts";
import { validateDist } from "../src/release/validate.ts";

function git(...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", ROOT, ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function main(): number {
  const dirty = git("status", "--porcelain", "--", "data");
  if (dirty) {
    console.error(
      `data/ has uncommitted changes, so the release's git_sha would be wrong; commit or revert them first:\n${dirty}`,
    );
    return 1;
  }
  const sections = readdirSync(DATA_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .flatMap((e) => bookSections(e.name))
    .map((l) => l.state);
  const outDir = join(ROOT, "dist");
  buildDist({
    sections,
    outDir,
    gitSha: git("rev-parse", "HEAD"),
    buildDate: new Date().toISOString().slice(0, 10),
  });
  const problems = validateDist(outDir, sections);
  const { statuses, gpt_verified_coverage } = coverageOf(sections);
  console.log(`Built ${outDir}: ${sections.length} sections`);
  for (const [status, n] of Object.entries(statuses)) console.log(`  ${status}: ${n}`);
  console.log(
    `${statuses.gpt_verified} ship modern text; GPT-verified coverage ${(gpt_verified_coverage * 100).toFixed(1)}%`,
  );
  if (!problems.length) return 0;
  console.error(
    `${problems.length} problem(s); do not release this build:\n${problems.join("\n")}`,
  );
  return 1;
}

if (import.meta.main) process.exit(main());
