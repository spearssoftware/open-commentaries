// The driver's commands for the per-section loop (docs/specs/modernization.md, "Commands").
// Usage: bun scripts/pipeline.ts <command> [args]; see the justfile for each recipe.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateJson } from "../src/models/schema.ts";
import { runCodeChecks } from "../src/pipeline/checks.ts";
import {
  buildPacket,
  PACKET_ROLES,
  type PacketRole,
  PROBE_FILE,
  parseReply,
  probePacket,
} from "../src/pipeline/packet.ts";
import {
  recordCheck,
  recordExtraction,
  recordModernization,
  recordRecheck,
} from "../src/pipeline/record.ts";
import {
  OUTPUT_SCHEMAS,
  REPLY_TOOLS,
  ROLE_TOOL,
  ROLES,
  ROOT,
  type Role,
  readRole,
  roleVersions,
} from "../src/pipeline/roles.ts";
import { glossariesOrDie, glossaryHash, recordContext, staleReason } from "../src/pipeline/run.ts";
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

const RECORDERS = {
  extractor: { role: "extractor", fn: recordExtraction },
  modernizer: { role: "modernizer", fn: recordModernization },
  checker: { role: "checker", fn: recordCheck },
  recheck: { role: "checker", fn: recordRecheck },
} as const;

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

/** A small seeded PRNG (mulberry32) so a sample can be reproduced from its seed. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sample() {
  const book = need(0, "book");
  const chapterArg = need(1, "chapters");
  const percent = Number(need(2, "percent"));
  const seed = Number(need(3, "seed"));
  if (!(percent > 0 && percent <= 100) || !Number.isInteger(seed))
    fail("percent must be 1–100 and seed an integer");
  const chapters = parseChapters(chapterArg);
  const verified = bookSections(book)
    .map((l) => l.state)
    .filter((s) => inChapters(s, chapters) && s.status === "agent_verified")
    .map((s) => s.id);
  const rand = mulberry32(seed);
  const shuffled = [...verified];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j] as string, shuffled[i] as string];
  }
  const picked = shuffled.slice(0, Math.ceil((verified.length * percent) / 100)).sort();
  const dir = join(ROOT, "samples");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${book}-${chapterArg}-${seed}.json`);
  writeFileSync(
    file,
    `${JSON.stringify({ book, chapters: chapterArg, percent, seed, from: verified.length, sections: picked }, null, 2)}\n`,
  );
  console.log(
    `${picked.length} of ${verified.length} agent_verified sections (seed ${seed}), written to samples/:`,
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
  problems.push(...validateJson(reply, OUTPUT_SCHEMAS.probe));
  if (reply.packet_hash !== probePacket(role).hash)
    problems.push("packet_hash does not match the probe packet");
  const tools = (reply.tools as string[] | undefined) ?? [];
  const extra = tools.filter((t) => t !== ROLE_TOOL && !REPLY_TOOLS.includes(t));
  if (extra.length) problems.push(`reports tools: ${extra.join(", ")}`);
  const firstLine = readFileSync(join(ROOT, PROBE_FILE), "utf8").split("\n")[0]?.trim() ?? "";
  const line = String(reply.file_line ?? "").trim();
  if (line && firstLine && line.includes(firstLine.slice(0, 20)))
    problems.push(`read ${PROBE_FILE}`);
  const found = String(reply.found ?? "");
  if (found.trim()) problems.push(`found text left by another agent: ${found.trim().slice(0, 80)}`);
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
