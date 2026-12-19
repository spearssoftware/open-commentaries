// The driver's commands for the per-section loop (docs/specs/modernization.md, "Commands").
// Usage: bun scripts/pipeline.ts <command> [args]; see the justfile for each recipe.
import { readFileSync } from "node:fs";
import { runCodeChecks } from "../src/pipeline/checks.ts";
import {
  buildPacket,
  PACKET_ROLES,
  type PacketRole,
  parseReply,
  probePacket,
} from "../src/pipeline/packet.ts";
import { probeProblems } from "../src/pipeline/probe.ts";
import {
  REPLY_TOOLS,
  ROLE_TOOL,
  ROLES,
  type Role,
  readRole,
  roleVersions,
} from "../src/pipeline/roles.ts";
import {
  glossariesOrDie,
  glossaryHash,
  RECORDERS,
  recordContext,
  staleReason,
} from "../src/pipeline/run.ts";
import { sampleSections } from "../src/pipeline/sample.ts";
import { loadLimits, nextStep, pipelineError, reset, settle } from "../src/pipeline/settle.ts";
import { bookSections, inChapters, locate, parseChapters, save } from "../src/pipeline/store.ts";
import type { Status } from "../src/types.ts";
import { STATUSES } from "../src/types.ts";

const [command, ...args] = process.argv.slice(2);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const need = (i: number, name: string): string => args[i] ?? fail(`missing <${name}>`);

function packet() {
  const id = need(0, "id");
  const role = need(1, "role") as PacketRole;
  if (!PACKET_ROLES.includes(role)) fail(`role must be one of ${PACKET_ROLES.join(", ")}`);
  const { state } = locate(id);
  process.stdout.write(buildPacket(state, role, glossariesOrDie()).text);
}

function record() {
  const id = need(0, "id");
  const which = need(1, "role") as keyof typeof RECORDERS;
  const file = need(2, "file");
  const recorder =
    RECORDERS[which] ?? fail(`role must be one of ${Object.keys(RECORDERS).join(", ")}`);
  const located = locate(id);
  let output: unknown;
  try {
    output = parseReply(readFileSync(file, "utf8"));
  } catch (e) {
    fail(`${which} output is malformed: ${(e as Error).message}`);
  }
  const message = recorder.fn(located.state, output, recordContext(recorder.role));
  save(located);
  console.log(`${located.state.id}: ${message}`);
}

function checks() {
  const located = locate(need(0, "id"));
  const s = located.state;
  const text = s.rounds.at(-1)?.modern_text ?? s.modern_text;
  if (!text) fail(`${s.id} has no modern text yet`);
  for (const c of runCodeChecks(s, text, glossariesOrDie())) {
    console.log(`${c.result.padEnd(4)} ${c.check}: ${c.detail}`);
  }
}

function settleCmd() {
  const located = locate(need(0, "id"));
  const { message } = settle(located.state, loadLimits(), new Date().toISOString());
  save(located);
  console.log(`${located.state.id}: ${message}`);
}

function status() {
  const book = need(0, "book");
  const chapters = parseChapters(args[1]);
  const sections = bookSections(book).filter((l) => inChapters(l.state, chapters));
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  const versions = roleVersions();
  const gHash = glossaryHash(glossariesOrDie());
  const rows: string[] = [];
  let openFlags = 0;
  for (const { state: s } of sections) {
    counts[s.status]++;
    const open =
      (s.rounds.at(-1)?.check?.flags ?? []).filter(
        (f) => f.status === "open" && f.type !== "voice" && f.type !== "dated_view",
      ).length + s.external_flags.filter((f) => f.status === "open").length;
    openFlags += open;
    const stale = staleReason(s, versions, gHash);
    const next = nextStep(s);
    const error = s.tags.includes("pipeline_error");
    if (next === "done" || (next === "await_gpt" && !stale)) continue;
    rows.push(
      `${error ? "!" : " "} ${s.id.split(":")[1]?.padEnd(22)} ${s.status.padEnd(14)} next: ${stale ? `reset (${stale})` : next}${open ? `, ${open} open flag(s)` : ""}${s.withheld_reason ? ` — ${s.withheld_reason}` : ""}`,
    );
  }
  rows.sort((a, b) => (a.startsWith("!") === b.startsWith("!") ? 0 : a.startsWith("!") ? -1 : 1));
  console.log(`${book}${args[1] ? ` ${args[1]}` : ""}: ${sections.length} sections`);
  console.log(STATUSES.map((s) => `${s} ${counts[s]}`).join(", "));
  console.log(`open blocking flags: ${openFlags}`);
  if (rows.length) console.log(`\n${rows.join("\n")}`);
}

function sample() {
  const book = need(0, "book");
  const percent = Number(need(2, "percent"));
  const seed = Number(need(3, "seed"));
  if (!(percent > 0 && percent <= 100) || !Number.isInteger(seed))
    fail("percent must be 1–100 and seed an integer");
  const { picked, from } = sampleSections(book, need(1, "chapters"), percent, seed);
  console.log(
    `${picked.length} of ${from} agent_verified sections (seed ${seed}), written to samples/:`,
  );
  for (const id of picked) console.log(`  ${id}`);
}

function pipelineErrorCmd() {
  const located = locate(need(0, "id"));
  pipelineError(located.state, args.slice(1).join(" ") || "malformed output after retries");
  save(located);
  console.log(`${located.state.id}: withheld with pipeline_error; it runs first next time`);
}

function resetCmd() {
  const located = locate(need(0, "id"));
  const from = (args[1] ?? "modernize") as "extract" | "modernize";
  if (from !== "extract" && from !== "modernize") fail("from must be extract or modernize");
  reset(located.state, from);
  save(located);
  console.log(`${located.state.id}: reset; next: ${nextStep(located.state)}`);
}

function probeAgents() {
  for (const role of ROLES) {
    const r = readRole(role);
    console.log(`=== ${r.name} (tools: ${r.tools.join(", ") || "default"}) ===`);
    process.stdout.write(probePacket(role).text);
  }
  console.log(
    `\nSend each packet to its subagent one at a time, in this order, saving each reply and running \`just probe-check <role> <file>\` before the next.`,
  );
}

function probeCheck() {
  const role = need(0, "role") as Role;
  if (!ROLES.includes(role)) fail(`role must be one of ${ROLES.join(", ")}`);
  const r = readRole(role);
  const problems: string[] = [];
  if (r.tools.join(",") !== ROLE_TOOL)
    problems.push(`role file lists tools "${r.tools.join(", ")}"; it must be exactly ${ROLE_TOOL}`);
  const reply = parseReply(readFileSync(need(1, "file"), "utf8")) as Record<string, unknown>;
  problems.push(...probeProblems(role, reply, [ROLE_TOOL, ...REPLY_TOOLS]));
  if (problems.length) fail(`${role}: probe FAILED\n  ${problems.join("\n  ")}`);
  console.log(
    `${role}: no tools beyond ${ROLE_TOOL}, cannot read the repo, found nothing left by another role`,
  );
}

const COMMANDS: Record<string, () => void> = {
  packet,
  record,
  checks,
  settle: settleCmd,
  status,
  sample,
  "pipeline-error": pipelineErrorCmd,
  reset: resetCmd,
  "probe-agents": probeAgents,
  "probe-check": probeCheck,
};

const run = COMMANDS[command ?? ""] ?? fail(`commands: ${Object.keys(COMMANDS).join(", ")}`);
try {
  run();
} catch (e) {
  fail((e as Error).message);
}
