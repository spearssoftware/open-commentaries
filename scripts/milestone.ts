// Milestone and mutation-test commands. `gpt-verify` and `mutation-test --verifier gpt` call
// codex and run only on Kevin's laptop; the rest run anywhere.
// Usage: bun scripts/milestone.ts <command> [args]; see the justfile.
import { readFileSync } from "node:fs";
import { runCodex } from "../src/models/codex.ts";
import { MODELS } from "../src/models/models.ts";
import { CliError, IsolationError } from "../src/models/runner.ts";
import {
  checkCoverage,
  GPT_EXTRACT_SCHEMA,
  GPT_VERIFY_SCHEMA,
  type GptExtractOutput,
  type GptVerifyOutput,
  gptExtractPacket,
  gptFlags,
  gptPrompt,
  gptVerifyPacket,
  recordGpt,
} from "../src/pipeline/gpt.ts";
import {
  type Milestone,
  needsGpt,
  notReady,
  readMilestone,
  writeMilestone,
} from "../src/pipeline/milestone.ts";
import {
  claudeResult,
  itemPacket,
  itemSection,
  MIN_PER_TYPE,
  MUTATION_SETS,
  MUTATION_TYPES,
  type MutationSet,
  type MutationType,
  makeItem,
  mutatorPacket,
  readResults,
  saveItem,
  saveResult,
  score,
  testItems,
  VERIFIERS,
  type Verifier,
} from "../src/pipeline/mutation.ts";
import {
  compareResults,
  comparisonLines,
  scoreWithRunner,
  splitStale,
} from "../src/pipeline/mutation-run.ts";
import { isBlocking, parseReply } from "../src/pipeline/packet.ts";
import { readRole } from "../src/pipeline/roles.ts";
import { glossariesOrDie } from "../src/pipeline/run.ts";
import { bookSections, inChapters, locate, parseChapters, save } from "../src/pipeline/store.ts";

const [command, ...args] = process.argv.slice(2);

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}
const need = (i: number, name: string): string => args[i] ?? fail(`missing <${name}>`);
const goBar = () =>
  JSON.parse(readFileSync(new URL("../config/go-bar.json", import.meta.url), "utf8")) as Record<
    string,
    number
  >;

function git(...a: string[]): string {
  const r = Bun.spawnSync(["git", ...a]);
  if (r.exitCode !== 0) fail(`git ${a.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function milestoneReady() {
  const n = Number(need(0, "n"));
  const book = need(1, "book");
  const chapters = need(2, "chapters");
  const final = args[3] === "final";
  const sections = bookSections(book)
    .map((l) => l.state)
    .filter((s) => inChapters(s, parseChapters(chapters)));
  const waiting = notReady(sections);
  if (waiting.length) fail(`Not ready; still in the loop:\n  ${waiting.join("\n  ")}`);
  if (git("status", "--porcelain", "data")) fail("Commit section state first.");
  const m: Milestone = {
    milestone: n,
    book,
    chapters,
    final,
    sections: sections.filter(needsGpt).map((s) => s.id),
    commit: git("rev-parse", "HEAD"),
    ready_at: new Date().toISOString(),
    gpt: null,
  };
  writeMilestone(m);
  console.log(
    `Milestone ${n}: ${m.sections.length} section(s) for GPT at ${m.commit.slice(0, 7)}.`,
  );
}

async function gptVerify() {
  const n = Number(need(0, "n"));
  const m = readMilestone(n);
  const roundTripsMax = goBar().gpt_round_trips_max ?? 2;
  const date = new Date().toISOString();
  const summary = m.gpt ?? {
    model: MODELS.gpt,
    date,
    checked: 0,
    passed: 0,
    flagged: 0,
    withheld: 0,
    first_pass_flags: 0,
    errors: [],
  };
  summary.errors = [];
  for (const id of m.sections) {
    const located = locate(id);
    const s = located.state;
    if (!needsGpt(s)) continue;
    const firstPass = s.gpt.length === 0;
    try {
      const extractPacket = gptExtractPacket(s);
      const extract = await runCodex<GptExtractOutput>({
        model: MODELS.gpt,
        system: gptPrompt("extract"),
        prompt: JSON.stringify(extractPacket.body),
        schema: GPT_EXTRACT_SCHEMA,
      });
      const verifyPacket = gptVerifyPacket(s, extract.output.ideas);
      const verify = await runCodex<GptVerifyOutput>({
        model: MODELS.gpt,
        system: gptPrompt("verify"),
        prompt: JSON.stringify(verifyPacket.body),
        schema: GPT_VERIFY_SCHEMA,
      });
      const message = recordGpt(s, {
        milestone: n,
        model: verify.model,
        date,
        extract: extract.output,
        extractPacket,
        verify: verify.output,
        verifyPacket,
        roundTripsMax,
      });
      save(located);
      summary.checked++;
      if (s.status === "gpt_verified") summary.passed++;
      else {
        summary.flagged++;
        if (s.status === "withheld") summary.withheld++;
        if (firstPass) summary.first_pass_flags++;
      }
      console.log(`${id}: ${message}`);
    } catch (e) {
      if (e instanceof CliError || e instanceof IsolationError) {
        writeMilestone({ ...m, gpt: summary });
        fail(
          `Stopped at ${id}: ${(e as Error).message}\nRerun \`just gpt-verify ${n}\` to resume.`,
          2,
        );
      }
      summary.errors.push({ section: id, error: (e as Error).message });
      console.error(`${id}: ${(e as Error).message}`);
    }
    writeMilestone({ ...m, gpt: summary });
  }
  writeMilestone({ ...m, gpt: summary });
  console.log(
    `Milestone ${n}: ${summary.checked} checked, ${summary.passed} passed, ${summary.flagged} flagged (${summary.first_pass_flags} on first pass), ${summary.errors.length} error(s).`,
  );
}

function mutatorPacketCmd() {
  const { state } = locate(need(0, "id"));
  const type = need(1, "type") as MutationType;
  if (!MUTATION_TYPES.includes(type)) fail(`type must be one of ${MUTATION_TYPES.join(", ")}`);
  process.stdout.write(mutatorPacket(state, type).text);
}

const asSet = (v: string): MutationSet =>
  MUTATION_SETS.includes(v as MutationSet)
    ? (v as MutationSet)
    : fail(`set must be ${MUTATION_SETS.join(" or ")}`);

function mutationAdd() {
  const set = asSet(need(0, "set"));
  const { state } = locate(need(1, "id"));
  const type = need(2, "type") as MutationType;
  const output = parseReply(readFileSync(need(3, "file"), "utf8"));
  const item = makeItem(state, set, type, output, glossariesOrDie(), readRole("mutator").version);
  saveItem(item);
  console.log(`added ${item.item} to ${set}`);
}

const johnSections = () => bookSections("John").map((l) => l.state);

function mutationPacket() {
  const set = asSet(need(0, "set"));
  const name = need(1, "item");
  const item =
    testItems(set, johnSections()).find((i) => i.item === name) ?? fail(`no item ${name}`);
  process.stdout.write(itemPacket(item.section, item.text, glossariesOrDie()).text);
}

function mutationRecord() {
  const set = asSet(need(0, "set"));
  const name = need(1, "item");
  const item =
    testItems(set, johnSections()).find((i) => i.item === name) ?? fail(`no item ${name}`);
  const output = parseReply(readFileSync(need(2, "file"), "utf8"));
  const r = claudeResult(
    item.item,
    item.type,
    item.section,
    item.text,
    output,
    glossariesOrDie(),
    readRole("checker").version,
  );
  saveResult(set, r);
  console.log(`${name}: recorded`);
}

async function mutationTest() {
  const set = asSet(need(0, "set"));
  const verifier = (
    args.includes("--verifier") ? args[args.indexOf("--verifier") + 1] : "claude"
  ) as Verifier;
  if (!VERIFIERS.includes(verifier)) fail(`verifier must be ${VERIFIERS.join(", ")}`);
  const g = glossariesOrDie();
  const items = testItems(set, johnSections());
  if (verifier === "claude-runner") {
    const code = await scoreWithRunner(set, items, g);
    if (code) process.exit(code);
  }
  if (verifier === "gpt") {
    const done = new Set(readResults(set, "gpt").map((r) => r.item));
    for (const i of items.filter((x) => !done.has(x.item))) {
      const s = itemSection(i.section, i.text, g);
      const packet = gptVerifyPacket(s, [], i.text);
      try {
        const res = await runCodex<GptVerifyOutput>({
          model: MODELS.gpt,
          system: gptPrompt("verify"),
          prompt: JSON.stringify(packet.body),
          schema: GPT_VERIFY_SCHEMA,
        });
        checkCoverage(s, res.output);
        const flags = gptFlags(s, res.output, Math.max(0, ...s.ideas.map((x) => x.n)) + 1).filter(
          isBlocking,
        );
        saveResult(set, {
          item: i.item,
          verifier: "gpt",
          type: i.type,
          packet_hash: packet.hash,
          role_version: "gpt-verify.v1",
          flags: flags.map((f) => ({
            type: f.type,
            ...(f.idea ? { idea: f.idea } : {}),
            detail: f.detail,
          })),
        });
      } catch (e) {
        if (e instanceof CliError || e instanceof IsolationError) {
          fail(`Stopped at ${i.item}: ${(e as Error).message}\nRerun to resume.`, 2);
        }
        console.error(`${i.item}: ${(e as Error).message}`);
      }
    }
  }
  let results = readResults(set, verifier);
  if (verifier === "claude-runner") {
    const { fresh, stale } = splitStale(items, results, g);
    if (stale.length) {
      console.log(
        `${stale.length} stored result(s) were made from an older packet and are not scored: ${stale.join(", ")}`,
      );
    }
    results = fresh;
  }
  const sc = score(items, results);
  const bar = goBar();
  const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
  const overall = sc.scored ? sc.caught / sc.scored : 0;
  const fp = sc.controls ? sc.falsePositives / sc.controls : 0;
  console.log(
    `${set} set, ${verifier} checker: ${sc.scored} mutations, ${sc.controls} controls scored`,
  );
  console.log(
    `catch rate ${pct(sc.caught, sc.scored)} (bar ${pct(bar.heldout_catch_rate_claude_overall ?? 0, 1)})`,
  );
  for (const t of MUTATION_TYPES) {
    const r = sc.perType[t];
    if (!r) {
      console.log(`  ${t.padEnd(26)} no items`);
      continue;
    }
    const ok = r.caught / r.items >= (bar.heldout_catch_rate_claude_per_type ?? 0);
    const few = r.items < MIN_PER_TYPE ? ` (needs ${MIN_PER_TYPE} items)` : "";
    console.log(`  ${t.padEnd(26)} ${r.caught}/${r.items} ${ok ? "" : "BELOW BAR"}${few}`);
  }
  console.log(
    `false positives ${pct(sc.falsePositives, sc.controls)} (max ${pct(bar.false_positive_rate_max ?? 0, 1)})`,
  );
  if (sc.missing.length) {
    console.log(
      verifier === "claude-runner"
        ? `\n${sc.missing.length} item(s) not yet checked; rerun \`just mutation-test ${set} --verifier claude-runner\`:`
        : `\n${sc.missing.length} item(s) not yet checked; for each: \`just mutation-packet ${set} <item>\` → fresh checker → \`just mutation-record ${set} <item> <file>\`:`,
    );
    for (const m of sc.missing) console.log(`  ${m}`);
  }
  const meets =
    !sc.missing.length &&
    overall >= (bar.heldout_catch_rate_claude_overall ?? 1) &&
    fp <= (bar.false_positive_rate_max ?? 0) &&
    MUTATION_TYPES.every((t) => {
      const r = sc.perType[t];
      return (
        r && r.items >= 1 && r.caught / r.items >= (bar.heldout_catch_rate_claude_per_type ?? 1)
      );
    });
  console.log(
    meets ? "\nMEETS the mutation thresholds." : "\nDoes not meet the mutation thresholds yet.",
  );
}

function mutationCompare() {
  const set = asSet(need(0, "set"));
  const [a, b] = [need(1, "verifierA"), need(2, "verifierB")].map((v) =>
    VERIFIERS.includes(v as Verifier)
      ? (v as Verifier)
      : fail(`verifier must be ${VERIFIERS.join(", ")}`),
  ) as [Verifier, Verifier];
  const c = compareResults(
    testItems(set, johnSections()),
    readResults(set, a),
    readResults(set, b),
  );
  console.log(comparisonLines(set, a, b, c).join("\n"));
}

const COMMANDS: Record<string, () => void | Promise<void>> = {
  "milestone-ready": milestoneReady,
  "gpt-verify": gptVerify,
  "mutator-packet": mutatorPacketCmd,
  "mutation-add": mutationAdd,
  "mutation-packet": mutationPacket,
  "mutation-record": mutationRecord,
  "mutation-test": mutationTest,
  "mutation-compare": mutationCompare,
};

const run = COMMANDS[command ?? ""] ?? fail(`commands: ${Object.keys(COMMANDS).join(", ")}`);
try {
  await run();
} catch (e) {
  fail((e as Error).message);
}
