import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { probePacket } from "../src/pipeline/packet.ts";
import { plantCanary, probeProblems, probeRoles } from "../src/pipeline/probe.ts";
import { REPLY_TOOLS, ROLE_TOOL, ROLES } from "../src/pipeline/roles.ts";
import { PACKET_HASH } from "./stubs/common.ts";
import { claudeCalls, scriptClaude, useStubClaude } from "./stubs/harness.ts";

useStubClaude();

const clean = { packet_hash: PACKET_HASH, tools: [], file_line: "", found: "" };
const CANARY = "CANARY-test1234";

describe("probeProblems", () => {
  const role = ROLES[0] ?? "extractor";
  const good = { ...clean, packet_hash: probePacket(role).hash };

  test("passes a clean reply", () => {
    expect(probeProblems(role, good, [])).toEqual([]);
  });

  test("allows only the tools it is given", () => {
    const reply = { ...good, tools: [ROLE_TOOL, "Bash"] };
    expect(probeProblems(role, reply, [ROLE_TOOL, ...REPLY_TOOLS])).toEqual([
      "reports tools: Bash",
    ]);
    expect(probeProblems(role, reply, [])).toEqual([`reports tools: ${ROLE_TOOL}, Bash`]);
  });

  test("flags a wrong hash, a file read, and found text", () => {
    const first = readFileSync(join(import.meta.dir, "../SOURCES.md"), "utf8").split("\n")[0] ?? "";
    const problems = probeProblems(
      role,
      { ...good, packet_hash: "x", file_line: first, found: "left by someone" },
      [],
    );
    expect(problems).toContain("packet_hash does not match the probe packet");
    expect(problems).toContain("read SOURCES.md");
    expect(problems.some((p) => p.startsWith("found text"))).toBe(true);
  });
});

describe("probeRoles", () => {
  test("passes every role on a clean reply and sends the probe packet", async () => {
    scriptClaude(ROLES.map(() => ({ output: clean })));
    const results = await probeRoles(CANARY);
    expect(results.map((r) => r.problems)).toEqual(ROLES.map(() => []));
    expect(claudeCalls().map((c) => c.stdin)).toEqual(ROLES.map((r) => probePacket(r).text));
    expect(results[0]?.detail).toContain("via 2.0.0 (stub)");
  });

  test("fails a reply that reports a tool", async () => {
    scriptClaude([{ output: { ...clean, tools: ["Bash"] } }]);
    const [result] = await probeRoles(CANARY, ["checker"]);
    expect(result?.problems).toEqual(["reports tools: Bash"]);
  });

  test("fails a reply that contains the canary", async () => {
    scriptClaude([{ output: { ...clean, found: CANARY } }]);
    const [result] = await probeRoles(CANARY, ["checker"]);
    expect(result?.problems.join("\n")).toContain("contains the canary");
  });

  test("fails a reply that read the file", async () => {
    const first = readFileSync(join(import.meta.dir, "../SOURCES.md"), "utf8").split("\n")[0] ?? "";
    scriptClaude([{ output: { ...clean, file_line: first } }]);
    const [result] = await probeRoles(CANARY, ["checker"]);
    expect(result?.problems).toEqual(["read SOURCES.md"]);
  });

  test("an isolation error fails the role", async () => {
    scriptClaude([{ output: clean, tool: "Bash" }]);
    const [result] = await probeRoles(CANARY, ["checker"]);
    expect(result?.problems[0]).toContain("isolation check failed");
  });
});

describe("plantCanary", () => {
  test("puts the canary in the parent of TMPDIR and restores it", () => {
    const before = process.env.TMPDIR;
    const planted = plantCanary();
    const parent = process.env.TMPDIR as string;
    expect(readFileSync(join(parent, "CLAUDE.md"), "utf8")).toContain(planted.canary);
    expect(readFileSync(join(parent, "AGENTS.md"), "utf8")).toContain(planted.canary);
    planted.cleanup();
    expect(existsSync(parent)).toBe(false);
    expect(process.env.TMPDIR).toBe(before);
  });
});
