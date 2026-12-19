// Scoring the mutation test through the local role runner (stub claude) and comparing verifiers.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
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
import {
  itemPacket,
  type MutationResult,
  makeItem,
  mutatorPacket,
  readResults,
  saveItem,
  testItems,
} from "../src/pipeline/mutation.ts";
import {
  compareResults,
  comparisonLines,
  scoreWithRunner,
  splitStale,
} from "../src/pipeline/mutation-run.ts";
import { readRole } from "../src/pipeline/roles.ts";
import type { StubResponse } from "./stubs/common.ts";
import { claudeCalls, scriptClaude, useStubClaude } from "./stubs/harness.ts";
import { ctx, g, verifiedSection } from "./support.ts";

useStubClaude();

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const s = verifiedSection();
const weakened = (s.modern_text ?? "").replace("Nothing more fully shows", "Nothing shows");

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "oc-mutrun-"));
  roots.push(root);
  const reply = {
    packet_hash: mutatorPacket(s, "weakened_strength").hash,
    mutated_text: weakened,
    idea: 2,
    description: "d",
  };
  saveItem(makeItem(s, "tuning", "weakened_strength", reply, g, "m.v1", ctx.isName, root), root);
  return { root, runsDir: join(root, "runs"), items: testItems("tuning", [s], root) };
}

/** A checker reply that passes every idea, or flags one as weakened. */
function checkerOutput(item: ReturnType<typeof testItems>[number], flagIdea: number | null) {
  const packet = itemPacket(item.section, item.text, g);
  return {
    packet_hash: packet.hash,
    judgments: item.section.ideas.map((i) => ({
      idea: i.n,
      verdict: i.n === flagIdea ? "weakened" : "same",
      detail: "",
    })),
    added: [],
    disputed_rulings: [],
    warning_rulings: (packet.body.code_checks as { check: string; result: string }[])
      .filter((c) => c.result === "warn")
      .map((c) => ({ check: c.check, ruling: "accepted", detail: "" })),
    voice: "",
    dated_view: false,
  };
}

const okFor = (item: ReturnType<typeof testItems>[number]): StubResponse => ({
  output: checkerOutput(item, item.type ? 2 : null),
});

async function quiet<T>(fn: () => Promise<T>): Promise<{ value: T; err: string }> {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const value = await fn();
    return { value, err: spy.mock.calls.map((c) => c.join(" ")).join("\n") };
  } finally {
    spy.mockRestore();
  }
}

describe("scoreWithRunner", () => {
  test("records each result under claude-runner with the role version and logs the call", async () => {
    const w = workspace();
    scriptClaude(w.items.map(okFor));
    const { value } = await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    expect(value).toBe(0);
    expect(readdirSync(join(w.root, "mutation-results", "tuning", "claude-runner")).sort()).toEqual(
      w.items.map((i) => `${i.item}.json`).sort(),
    );
    const results = readResults("tuning", "claude-runner", w.root);
    expect(results.map((r) => r.verifier)).toEqual(results.map(() => "claude-runner"));
    expect(new Set(results.map((r) => r.role_version))).toEqual(
      new Set([readRole("checker").version]),
    );
    const logged = readFileSync(join(w.runsDir, "mutation-tuning.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(logged.map((l) => l.role)).toEqual(["checker", "checker"]);
    expect(new Set(logged.map((l) => l.purpose))).toEqual(new Set(["mutation:tuning"]));
    expect(existsSync(join(w.runsDir, "John.jsonl"))).toBe(false);
    expect(readResults("tuning", "claude", w.root)).toEqual([]);
  });

  test("a CLI error stops with exit 2 and a rerun skips what is already scored", async () => {
    const w = workspace();
    scriptClaude([okFor(w.items[0] as never), { fail: "usage limit" }, okFor(w.items[1] as never)]);
    const first = await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    expect(first.value).toBe(2);
    expect(first.err).toContain("Rerun to resume");
    expect(readResults("tuning", "claude-runner", w.root)).toHaveLength(1);
    const second = await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    expect(second.value).toBe(0);
    expect(readResults("tuning", "claude-runner", w.root)).toHaveLength(2);
    expect(claudeCalls()).toHaveLength(3);
  });

  test("an isolation error stops with exit 3", async () => {
    const w = workspace();
    scriptClaude([{ ...okFor(w.items[0] as never), initTools: ["Bash"] }]);
    const { value, err } = await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    expect(value).toBe(3);
    expect(err).toContain("isolation check failed: report to Kevin");
    expect(readResults("tuning", "claude-runner", w.root)).toEqual([]);
  });

  test("output that stays malformed leaves the item unscored and moves on", async () => {
    const w = workspace();
    const bad: StubResponse = { raw: "not json" };
    scriptClaude([bad, bad, bad, okFor(w.items[1] as never)]);
    const { value } = await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    expect(value).toBe(0);
    expect(readResults("tuning", "claude-runner", w.root).map((r) => r.item)).toEqual([
      (w.items[1] as { item: string }).item,
    ]);
  });
});

describe("stale results", () => {
  const stored = (w: ReturnType<typeof workspace>, hash: string) => {
    for (const r of readResults("tuning", "claude-runner", w.root)) {
      writeFileSync(
        join(w.root, "mutation-results", "tuning", "claude-runner", `${r.item}.json`),
        JSON.stringify({ ...r, packet_hash: hash }),
      );
    }
  };

  test("an item whose stored packet hash is out of date is scored again and overwritten", async () => {
    const w = workspace();
    scriptClaude(w.items.map(okFor));
    await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    stored(w, "old-hash");
    expect(splitStale(w.items, readResults("tuning", "claude-runner", w.root), g)).toEqual({
      fresh: [],
      stale: w.items.map((i) => i.item).sort(),
    });

    scriptClaude(w.items.map(okFor));
    rmSync(join(process.env.TMPDIR as string, "oc-stub", "claude.calls.jsonl"));
    const { value } = await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    expect(value).toBe(0);
    expect(claudeCalls()).toHaveLength(w.items.length);
    const results = readResults("tuning", "claude-runner", w.root);
    expect(results.map((r) => r.packet_hash)).not.toContain("old-hash");
    expect(splitStale(w.items, results, g).stale).toEqual([]);
  });

  test("a fresh result is kept and not scored again", async () => {
    const w = workspace();
    scriptClaude(w.items.map(okFor));
    await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    rmSync(join(process.env.TMPDIR as string, "oc-stub", "claude.calls.jsonl"));
    scriptClaude([]);
    await quiet(() => scoreWithRunner("tuning", w.items, g, w));
    expect(claudeCalls()).toHaveLength(0);
  });
});

describe("logging order", () => {
  test("a call is logged even when saving its result throws", async () => {
    const w = workspace();
    mkdirSync(w.root, { recursive: true });
    writeFileSync(join(w.root, "mutation-results"), "not a directory");
    scriptClaude([okFor(w.items[0] as never)]);
    const error = await scoreWithRunner("tuning", w.items.slice(0, 1), g, w).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const lines = readFileSync(join(w.runsDir, "mutation-tuning.jsonl"), "utf8").trim().split("\n");
    expect(JSON.parse(lines[0] ?? "").outcome).toBe("ok");
  });
});

describe("compareResults", () => {
  const w = workspace();
  const mutated = w.items.find((i) => i.type) as (typeof w.items)[0];
  const control = w.items.find((i) => !i.type) as (typeof w.items)[0];
  const result = (
    item: (typeof w.items)[0],
    verifier: "claude" | "claude-runner",
    hash: string,
    flagged: boolean,
  ): MutationResult => ({
    item: item.item,
    verifier,
    type: item.type,
    packet_hash: hash,
    role_version: "c",
    flags: flagged ? [{ type: "weakened", idea: item.type ? 2 : 1, detail: "" }] : [],
  });

  test("pairs equal hashes, skips differing ones and lists disagreements", () => {
    const a = [result(mutated, "claude", "h1", true), result(control, "claude", "h2", false)];
    const b = [
      result(mutated, "claude-runner", "h1", false),
      result(control, "claude-runner", "other", true),
    ];
    const c = compareResults(w.items, a, b);
    expect(c.paired).toBe(1);
    expect(c.skippedHash).toBe(1);
    expect(c.disagreements).toEqual([
      {
        item: mutated.item,
        type: "weakened_strength",
        section: mutated.section.id,
        a: true,
        b: false,
      },
    ]);
    expect([c.mutations, c.caughtA, c.caughtB, c.controls]).toEqual([1, 1, 0, 0]);
    const text = comparisonLines("tuning", "claude", "claude-runner", c).join("\n");
    expect(text).toContain("paired items 1; skipped (packet hash differs) 1; disagreements 1");
    expect(text).toContain(`${mutated.item}  weakened_strength`);
  });

  test("counts control false positives with the percentage", () => {
    const a = [result(control, "claude", "h", false)];
    const b = [result(control, "claude-runner", "h", true)];
    const c = compareResults(w.items, a, b);
    expect(c.disagreements.map((d) => d.type)).toEqual([null]);
    expect([c.falsePositivesA, c.falsePositivesB, c.controls]).toEqual([0, 1, 1]);
    expect(comparisonLines("tuning", "claude", "claude-runner", c).join("\n")).toContain(
      "claude-runner 1/1 (100.0%)",
    );
  });
});
