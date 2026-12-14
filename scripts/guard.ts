// CI guard: fails when a PR changes a guarded file without the kevin-approved label.
// Usage: bun scripts/guard.ts <base-sha> <head-sha>, with PR_LABELS set to a JSON array of names.
import { APPROVAL_LABEL, guardedChanges } from "../src/guard.ts";

const [base, head] = process.argv.slice(2);
if (!base || !head) throw new Error("usage: bun scripts/guard.ts <base-sha> <head-sha>");
const diff = Bun.spawnSync(["git", "diff", "--name-only", `${base}...${head}`]);
if (diff.exitCode !== 0) throw new Error(`git diff failed: ${diff.stderr.toString()}`);
const changed = diff.stdout.toString().split("\n").filter(Boolean);
const existsOnBase = (guard: string) =>
  Bun.spawnSync(["git", "cat-file", "-e", `${base}:${guard.replace(/\/$/, "")}`]).exitCode === 0;
const touched = guardedChanges(changed, existsOnBase);
const labels = JSON.parse(process.env.PR_LABELS ?? "[]") as string[];
if (touched.length && !labels.includes(APPROVAL_LABEL)) {
  console.error(
    `This PR changes guarded files (${touched.join(", ")}). Only Kevin may change them, by adding the "${APPROVAL_LABEL}" label.`,
  );
  process.exit(1);
}
console.log(
  touched.length
    ? `Guarded files changed with "${APPROVAL_LABEL}": ${touched.join(", ")}`
    : "No guarded files changed.",
);
