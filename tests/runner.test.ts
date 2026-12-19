import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaude } from "../src/models/claude.ts";
import { featuresToDisable, runCodex } from "../src/models/codex.ts";
import { MODELS } from "../src/models/models.ts";
import {
  CliError,
  IsolationError,
  MalformedOutputError,
  type ModelCall,
  TimeoutError,
} from "../src/models/runner.ts";
import { probePacket } from "../src/pipeline/packet.ts";
import { acceptRecording, OutputRejectedError } from "../src/pipeline/record.ts";
import { loadRole, roleSystemPrompt, runRole } from "../src/pipeline/role-runner.ts";
import { AGENTS_DIR, OUTPUT_SCHEMAS, ROLE_FILES, ROLES } from "../src/pipeline/roles.ts";
import {
  type CallRecord,
  logCall,
  logFailure,
  outcomeOf,
  usageFile,
} from "../src/pipeline/usage-log.ts";
import type { StubResponse } from "./stubs/common.ts";

const STUBS = join(import.meta.dir, "stubs");
const originalTmp = process.env.TMPDIR;
const roots: string[] = [];

process.env.CLAUDE_BIN = join(STUBS, "claude");
process.env.CODEX_BIN = join(STUBS, "codex");
// Present in the parent; the stubs fail if any of these reach them.
process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
process.env.CLAUDECODE = "1";
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
process.env.OPENAI_API_KEY = "sk-should-not-leak";

const call: ModelCall = {
  model: "test-model",
  system: "You extract claims.",
  prompt: "Original text goes here.",
  schema: {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  },
};

function script(cli: "claude" | "codex", responses: StubResponse[]): void {
  writeFileSync(
    join(process.env.TMPDIR as string, "oc-stub", `${cli}.json`),
    JSON.stringify(responses),
  );
}

function calls(
  cli: "claude" | "codex",
): { args: string[]; stdin: string; system?: string; model: string }[] {
  const log = join(process.env.TMPDIR as string, "oc-stub", `${cli}.calls.jsonl`);
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

beforeEach(() => {
  const root = mkdtempSync(join(originalTmp ?? tmpdir(), "oc-runner-test-"));
  roots.push(root);
  process.env.TMPDIR = root;
  mkdirSync(join(root, "oc-stub"));
});

afterAll(() => {
  // Assigning undefined would store the string "undefined" and break later tests' tmpdir().
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const leftoverDirs = () => readdirSync(process.env.TMPDIR as string).filter((d) => d !== "oc-stub");

describe("runClaude", () => {
  test("returns validated output with model, version, and usage", async () => {
    script("claude", [{ output: { answer: "ok" } }]);
    const result = await runClaude(call);
    expect(result.output).toEqual({ answer: "ok" });
    expect(result.model).toBe("test-model");
    expect(result.cliVersion).toBe("2.0.0 (stub)");
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 3,
      costUsd: 0.01,
    });
    expect(result.attempts).toBe(1);
    const [c] = calls("claude");
    expect(c?.stdin).toBe(call.prompt);
    expect(c?.system).toBe(call.system);
    expect(leftoverDirs()).toEqual([]);
  });

  test("retries malformed output up to two times", async () => {
    script("claude", [
      { raw: "not json" },
      { output: { wrong: 1 } },
      { output: { answer: "third" } },
    ]);
    const result = await runClaude(call);
    expect(result.output).toEqual({ answer: "third" });
    expect(result.attempts).toBe(3);
    expect(calls("claude")).toHaveLength(3);
  });

  test("gives up after three malformed replies", async () => {
    script("claude", [{ raw: "a" }, { raw: "b" }, { raw: "c" }, { output: { answer: "never" } }]);
    expect(runClaude(call)).rejects.toBeInstanceOf(MalformedOutputError);
    await Bun.sleep(0);
  });

  test("a CLI failure is not retried", async () => {
    script("claude", [{ fail: "Claude usage limit reached" }, { output: { answer: "never" } }]);
    const error = await runClaude(call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CliError);
    expect(String(error)).toContain("usage limit");
    expect(calls("claude")).toHaveLength(1);
  });

  test("a tool call fails the call", async () => {
    script("claude", [{ output: { answer: "x" }, tool: "Read" }]);
    expect(await runClaude(call).catch((e: unknown) => e)).toBeInstanceOf(IsolationError);
  });

  test("an init event listing tools fails the call", async () => {
    script("claude", [{ output: { answer: "x" }, initTools: ["StructuredOutput", "Bash"] }]);
    const error = await runClaude(call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(String(error)).toContain("Bash");
  });

  test("the stub rejects a call without --include-hook-events", async () => {
    script("claude", [{ output: { answer: "x" } }]);
    await runClaude(call);
    const args = (calls("claude")[0]?.args ?? []).filter((a) => a !== "--include-hook-events");
    const empty = mkdtempSync(join(process.env.TMPDIR as string, "stub-cwd-"));
    const r = Bun.spawnSync([join(STUBS, "claude"), ...args], {
      cwd: empty,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      stdin: new TextEncoder().encode("x"),
    });
    expect(r.exitCode).toBe(97);
    expect(r.stderr.toString()).toContain("missing flag --include-hook-events");
  });

  test("writing to the working directory fails the call", async () => {
    script("claude", [{ output: { answer: "x" }, writeFile: true }]);
    expect(await runClaude(call).catch((e: unknown) => e)).toBeInstanceOf(IsolationError);
    expect(leftoverDirs()).toEqual([]);
  });
});

describe("isolation outranks every other failure", () => {
  const writes = { writeFile: true };

  test("malformed output after a write is an isolation error and is not retried", async () => {
    script("claude", [{ ...writes, raw: "not json" }, { output: { answer: "never" } }]);
    const error = await runClaude(call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(String(error)).toContain("leak.txt");
    expect(calls("claude")).toHaveLength(1);
    expect(leftoverDirs()).toEqual([]);
  });

  test("a CLI error after a write is an isolation error", async () => {
    script("claude", [{ ...writes, fail: "usage limit reached" }]);
    const error = await runClaude(call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(error).not.toBeInstanceOf(CliError);
    expect(calls("claude")).toHaveLength(1);
    expect(leftoverDirs()).toEqual([]);
  });

  test("a rejection by the accept hook after a write is an isolation error", async () => {
    script("claude", [{ ...writes, output: { answer: "x" } }, { output: { answer: "never" } }]);
    const error = await runClaude({
      ...call,
      accept: () => {
        throw new Error("no");
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(calls("claude")).toHaveLength(1);
  });

  test("a timeout after a write is an isolation error", async () => {
    const saved = process.env.OC_CALL_TIMEOUT_MS;
    process.env.OC_CALL_TIMEOUT_MS = "500";
    try {
      script("claude", [{ ...writes, output: { answer: "late" }, delayMs: 5000 }]);
      const error = await runClaude(call).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IsolationError);
      expect(leftoverDirs()).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.OC_CALL_TIMEOUT_MS;
      else process.env.OC_CALL_TIMEOUT_MS = saved;
    }
  });
});

describe("extensions in the init event", () => {
  const keys = ["mcp_servers", "slash_commands", "skills"] as const;

  for (const mode of ["schema", "text"] as const) {
    test.each(keys)(`a non-empty %s list fails the call in ${mode} mode`, async (key) => {
      script("claude", [{ output: { answer: "x" }, initExtensions: { [key]: ["something"] } }]);
      const error = await runClaude(mode === "text" ? { ...call, mode } : call).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(IsolationError);
      expect(String(error)).toContain(key);
      expect(calls("claude")).toHaveLength(1);
    });
  }
});

const textCall: ModelCall = { ...call, mode: "text" };

describe("runClaude text mode", () => {
  test("drops the schema flag, parses the result text, and passes effort", async () => {
    script("claude", [{ raw: '```json\n{"answer":"ok"}\n```' }]);
    const result = await runClaude({ ...textCall, effort: "high" });
    expect(result.output).toEqual({ answer: "ok" });
    const [c] = calls("claude");
    expect(c?.args).not.toContain("--json-schema");
    expect(c?.args.slice(c.args.indexOf("--effort"), c.args.indexOf("--effort") + 2)).toEqual([
      "--effort",
      "high",
    ]);
  });

  test("schema mode keeps the schema flag and omits effort unless asked", async () => {
    script("claude", [{ output: { answer: "ok" } }]);
    await runClaude(call);
    const [c] = calls("claude");
    expect(c?.args).toContain("--json-schema");
    expect(c?.args).not.toContain("--effort");
  });

  test("a reply that is not a schema-valid object is retried", async () => {
    script("claude", [{ raw: "no braces" }, { raw: '{"wrong":1}' }, { output: { answer: "x" } }]);
    const result = await runClaude(textCall);
    expect(result.attempts).toBe(3);
  });

  test("any tool in the init event fails the call, StructuredOutput included", async () => {
    script("claude", [{ output: { answer: "x" }, initTools: ["StructuredOutput"] }]);
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
  });

  test("any tool call fails the call", async () => {
    script("claude", [{ output: { answer: "x" }, tool: "StructuredOutput" }]);
    expect(await runClaude(textCall).catch((e: unknown) => e)).toBeInstanceOf(IsolationError);
  });

  test.each([
    ["prose before the JSON", 'Here you go:\n{"answer":"ok"}'],
    ["prose after the JSON", '{"answer":"ok"}\nHope that helps.'],
    ["prose before a fenced block", 'Here:\n```json\n{"answer":"ok"}\n```'],
    ["two objects", '{"answer":"a"}\n{"answer":"b"}'],
    ["an array", '[{"answer":"ok"}]'],
  ])("%s is malformed output", async (_name, raw) => {
    script("claude", [{ raw }, { raw }, { raw }]);
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MalformedOutputError);
    expect((error as MalformedOutputError).replies).toEqual([raw, raw, raw]);
    expect(calls("claude")).toHaveLength(3);
  });

  test("a fenced object with no language tag is accepted", async () => {
    script("claude", [{ raw: '```\n{"answer":"ok"}\n```' }]);
    expect((await runClaude(textCall)).output).toEqual({ answer: "ok" });
  });

  test("exposes the raw text of every attempt and sums their usage", async () => {
    script("claude", [{ raw: "no braces" }, { output: { answer: "x" } }]);
    const result = await runClaude(textCall);
    expect(result.replies).toEqual(["no braces", '{"answer":"x"}']);
    expect(result.usage.inputTokens).toBe(20);
    expect(result.usage.costUsd).toBeCloseTo(0.02);
  });

  test("a usage-limit message that is not JSON is a CLI error, not malformed output", async () => {
    script("claude", [{ raw: "You've hit your usage limit. Try again at 5pm." }]);
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CliError);
    expect(calls("claude")).toHaveLength(1);
  });

  test("an API error message is a CLI error", async () => {
    script("claude", [{ raw: "API Error: 529 overloaded" }]);
    expect(await runClaude(textCall).catch((e: unknown) => e)).toBeInstanceOf(CliError);
  });

  test("a numbered API error with a JSON body is a CLI error", async () => {
    script("claude", [
      { raw: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' },
    ]);
    expect(await runClaude(textCall).catch((e: unknown) => e)).toBeInstanceOf(CliError);
  });

  test("limit wording in prose around JSON is malformed output, not a CLI error", async () => {
    const prose = { raw: 'Sorry, the model was overloaded. {"answer":"x"}' };
    script("claude", [prose, prose, prose]);
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MalformedOutputError);
    expect(error).not.toBeInstanceOf(CliError);
  });

  test("limit wording inside a valid reply is not a CLI error", async () => {
    script("claude", [{ raw: '{"answer":"the usage limit was reached"}' }]);
    expect((await runClaude(textCall)).output).toEqual({ answer: "the usage limit was reached" });
  });
});

describe("hooks, plugins, and other tool-call block types", () => {
  test.each(["hook_started", "hook_response"])("a %s system event fails the call", async (sub) => {
    script("claude", [{ output: { answer: "x" }, systemEvent: sub }]);
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(String(error)).toContain(sub);
  });

  test("other system subtypes are tolerated", async () => {
    script("claude", [{ output: { answer: "x" }, systemEvent: "status" }]);
    expect((await runClaude(textCall)).output).toEqual({ answer: "x" });
  });

  test("an installed plugin fails the call", async () => {
    const plugins = [
      { name: "verbs", path: "builtin" },
      { name: "thing", path: "/Users/x/.claude/plugins/thing" },
    ];
    script("claude", [{ output: { answer: "x" }, initPlugins: plugins }]);
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(String(error)).toContain("thing");
    expect(String(error)).not.toContain("verbs");
  });

  test("built-in plugins are allowed", async () => {
    script("claude", [
      { output: { answer: "x" }, initPlugins: [{ name: "verbs", path: "builtin" }] },
    ]);
    expect((await runClaude(textCall)).output).toEqual({ answer: "x" });
  });

  test("an empty plugins list is fine", async () => {
    script("claude", [{ output: { answer: "x" }, initPlugins: [] }]);
    expect((await runClaude(textCall)).output).toEqual({ answer: "x" });
  });

  test.each(["server_tool_use", "mcp_tool_use"])("a %s block fails the call", async (type) => {
    script("claude", [{ output: { answer: "x" }, tool: "web_search", toolBlockType: type }]);
    const error = await runClaude(call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(String(error)).toContain("web_search");
  });
});

describe("accept hook", () => {
  test("rejections share the two-retry budget", async () => {
    script("claude", [
      { output: { answer: "bad" } },
      { output: { answer: "bad" } },
      { output: { answer: "good" } },
    ]);
    const seen: unknown[] = [];
    const result = await runClaude({
      ...textCall,
      accept: (o) => {
        seen.push(o);
        if ((o as { answer: string }).answer === "bad")
          throw new MalformedOutputError("hash mismatch");
      },
    });
    expect(result.attempts).toBe(3);
    expect(seen).toHaveLength(3);
  });

  test("gives up with malformed output after three rejections", async () => {
    script("claude", [
      { output: { answer: "a" } },
      { output: { answer: "b" } },
      { output: { answer: "c" } },
      { output: { answer: "never" } },
    ]);
    const error = await runClaude({
      ...textCall,
      accept: () => {
        throw new MalformedOutputError("always no");
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MalformedOutputError);
    expect(String(error)).toContain("always no");
    expect(calls("claude")).toHaveLength(3);
  });

  test("any other error aborts the call without a retry", async () => {
    script("claude", [{ output: { answer: "a" } }, { output: { answer: "b" } }]);
    const error = await runClaude({
      ...textCall,
      accept: () => {
        throw new Error("state precondition");
      },
    }).catch((e: unknown) => e);
    expect(error).toEqual(new Error("state precondition"));
    expect(calls("claude")).toHaveLength(1);
  });

  test("works in schema mode too", async () => {
    script("claude", [{ output: { answer: "a" } }, { output: { answer: "b" } }]);
    let n = 0;
    const result = await runClaude({
      ...call,
      accept: () => {
        if (n++ === 0) throw new MalformedOutputError("first no");
      },
    });
    expect(result.attempts).toBe(2);
  });
});

describe("timeout", () => {
  const saved = process.env.OC_CALL_TIMEOUT_MS;
  afterAll(() => {
    if (saved === undefined) delete process.env.OC_CALL_TIMEOUT_MS;
    else process.env.OC_CALL_TIMEOUT_MS = saved;
  });

  test("kills a hung CLI and raises a CliError", async () => {
    process.env.OC_CALL_TIMEOUT_MS = "300";
    script("claude", [{ output: { answer: "late" }, delayMs: 5000 }]);
    const started = performance.now();
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error).toBeInstanceOf(CliError);
    expect(String(error)).toContain("300 ms");
    expect(performance.now() - started).toBeLessThan(4000);
    expect(calls("claude")).toHaveLength(1);
    expect(leftoverDirs()).toEqual([]);
  });

  test("a bad override is rejected, not ignored", async () => {
    process.env.OC_CALL_TIMEOUT_MS = "soon";
    script("claude", [{ output: { answer: "x" } }]);
    const error = await runClaude(textCall).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CliError);
    expect(calls("claude")).toHaveLength(0);
  });
});

const probeReply = (role: string) => ({
  packet_hash: probePacket(role).hash,
  tools: [],
  file_line: "",
  found: "",
});

describe("runRole", () => {
  test("sends the role body without front matter and the packet verbatim", async () => {
    const packet = probePacket("checker");
    script("claude", [{ output: probeReply("checker") }]);
    const result = await runRole("checker", packet, { schema: "probe" });
    const [c] = calls("claude");
    expect(c?.stdin).toBe(packet.text);
    expect(c?.stdin.startsWith("packet_hash: ")).toBe(true);
    const system = c?.system ?? "";
    expect(system).toBe(roleSystemPrompt("checker"));
    expect(system.startsWith("---")).toBe(false);
    expect(system).not.toContain("version: ");
    expect(system.startsWith("You check one modern-English")).toBe(true);
    expect(c?.model).toBe(MODELS.claude);
    expect(result.roleVersion).toBe(loadRole("checker").version);
    expect(result.effort).toBe("high");
    expect(c?.args).toContain("high");
    expect(c?.args).not.toContain("--json-schema");
  });

  test.each(ROLES)("validates %s replies against that role's schema", async (role) => {
    script("claude", [
      { output: { packet_hash: "x" } },
      { output: { packet_hash: "x" } },
      { output: { packet_hash: "x" } },
    ]);
    const error = await runRole(role, probePacket(role)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MalformedOutputError);
    expect(String(error)).toContain("does not match the schema");
    expect(OUTPUT_SCHEMAS[role]).toBeDefined();
  });

  test("passes the accept hook through", async () => {
    script("claude", [{ output: probeReply("mutator") }, { output: probeReply("mutator") }]);
    let n = 0;
    const result = await runRole("mutator", probePacket("mutator"), {
      schema: "probe",
      accept: () => {
        if (n++ === 0) throw new MalformedOutputError("stale packet");
      },
    });
    expect(result.attempts).toBe(2);
  });

  test("rejects a role file whose model family the runner does not use", async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR as string, "agents-"));
    for (const role of ROLES) {
      const file = `${ROLE_FILES[role]}.md`;
      const text = readFileSync(join(AGENTS_DIR, file), "utf8").replace(
        "model: opus",
        "model: sonnet",
      );
      writeFileSync(join(dir, file), text);
    }
    script("claude", [{ output: probeReply("checker") }]);
    const error = await runRole("checker", probePacket("checker"), { schema: "probe", dir }).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toContain('model family "sonnet"');
    expect(calls("claude")).toHaveLength(0);
  });

  test("reads each role file once per process", () => {
    expect(loadRole("extractor")).toBe(loadRole("extractor"));
  });
});

describe("usage log", () => {
  const record: CallRecord = {
    ts: "2026-12-19T00:00:00.000Z",
    role: "checker",
    section: "matthew-henry-concise:John.1.1-John.1.5",
    packet_hash: "abc",
    model: "test-model",
    effort: "high",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 3,
      costUsd: 0.01,
    },
    purpose: "loop",
    durationMs: 1234,
    attempts: 2,
    outcome: "ok",
  };

  test("appends one JSON line per call to runs/<book>.jsonl", () => {
    const dir = join(process.env.TMPDIR as string, "runs");
    logCall(record, dir);
    logCall({ ...record, outcome: "timeout", usage: null, model: null, attempts: null }, dir);
    const lines = readFileSync(join(dir, "John.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toEqual(record);
    expect(JSON.parse(lines[1] ?? "").outcome).toBe("timeout");
  });

  test("names the file by purpose: book, probe, or mutation set", () => {
    expect(usageFile(record)).toBe("John.jsonl");
    expect(usageFile({ ...record, purpose: "probe" })).toBe("probe.jsonl");
    expect(usageFile({ ...record, purpose: "mutation:heldout" })).toBe("mutation-heldout.jsonl");
  });

  test("a failure that was malformed logs the usage its attempts spent", () => {
    const dir = join(process.env.TMPDIR as string, "runs-failure");
    const error = new MalformedOutputError("x");
    error.usage = record.usage;
    const base = {
      role: "checker",
      section: record.section,
      packet_hash: "p",
      purpose: "loop",
    } as const;
    const file = logFailure(base, performance.now(), error, dir);
    const line = JSON.parse(readFileSync(file, "utf8").trim());
    expect(line.outcome).toBe("malformed");
    expect(line.usage).toEqual(record.usage);
    expect(line.purpose).toBe("loop");
  });

  test("maps errors to outcomes", () => {
    expect(outcomeOf(new MalformedOutputError("x"))).toBe("malformed");
    expect(outcomeOf(new CliError("x"))).toBe("cli_error");
    expect(outcomeOf(new TimeoutError("x"))).toBe("timeout");
    expect(outcomeOf(new IsolationError("x"))).toBe("isolation_error");
    expect(() => outcomeOf(new Error("x"))).toThrow();
  });
});

describe("acceptRecording", () => {
  test("turns a rejected reply into malformed output and lets other errors through", () => {
    const rejected = acceptRecording(() => {
      throw new OutputRejectedError("bad reply");
    });
    expect(() => rejected({})).toThrow(MalformedOutputError);
    const broken = acceptRecording(() => {
      throw new Error("both extractions are already recorded");
    });
    expect(() => broken({})).toThrow("both extractions are already recorded");
    expect(() => broken({})).not.toThrow(MalformedOutputError);
  });
});

describe("runCodex", () => {
  test("disables every non-allowlisted feature and reads the output file", async () => {
    script("codex", [{ output: { answer: "ok" } }]);
    const result = await runCodex(call);
    expect(result.output).toEqual({ answer: "ok" });
    expect(result.model).toBe("test-model");
    expect(result.cliVersion).toBe("codex-cli 0.0.0-stub");
    expect(result.usage).toEqual({
      inputTokens: 20,
      outputTokens: 7,
      cachedInputTokens: 0,
      cacheCreationInputTokens: null,
      costUsd: null,
    });
    const [c] = calls("codex");
    expect(c?.stdin).toBe(`${call.system}\n\n${call.prompt}`);
    expect(c?.args).not.toContain("auth_elicitation");
    expect(c?.args).not.toContain("resize_all_images");
    expect(leftoverDirs()).toEqual([]);
  });

  test("an unreadable features list fails closed", () => {
    const fake = join(process.env.TMPDIR as string, "fake-codex");
    writeFileSync(
      fake,
      "#!/bin/sh\necho 'feature,stage,enabled'\necho 'shell_tool,stable,true'\n",
      { mode: 0o755 },
    );
    expect(() => featuresToDisable(fake, { PATH: process.env.PATH ?? "" })).toThrow(IsolationError);
  });

  test("a command execution item fails the call", async () => {
    script("codex", [{ output: { answer: "x" }, tool: "command_execution" }]);
    const error = await runCodex(call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsolationError);
    expect(String(error)).toContain("command_execution");
  });

  test("malformed output is retried; failures are not", async () => {
    script("codex", [{ raw: "{oops" }, { output: { answer: "ok" } }]);
    expect((await runCodex(call)).attempts).toBe(2);
    rmSync(join(process.env.TMPDIR as string, "oc-stub", "codex.calls.jsonl"));
    script("codex", [{ fail: "rate limited" }]);
    expect(await runCodex(call).catch((e: unknown) => e)).toBeInstanceOf(CliError);
  });
});
