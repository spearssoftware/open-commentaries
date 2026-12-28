import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readMilestone } from "../src/pipeline/milestone.ts";
import { readItems, readResults } from "../src/pipeline/mutation.ts";
import { ROOT } from "../src/pipeline/roles.ts";
import { bookSections } from "../src/pipeline/store.ts";
import { datedViews, type GoBar, pilotReport, type ReportInput } from "../src/report/render.ts";
import {
  firstPass,
  pickShipped,
  rechecks,
  recordedScore,
  upperBound95,
  usageRows,
} from "../src/report/stats.ts";
import type { Flag, SectionState } from "../src/types.ts";
import { verifiedSection } from "./support.ts";

const sections = bookSections("John").map((l) => l.state);
const goBar = JSON.parse(readFileSync(join(ROOT, "config/go-bar.json"), "utf8")) as GoBar;
const input = (over: Partial<ReportInput> = {}): ReportInput => ({
  book: "John",
  sections,
  milestones: [readMilestone(5)],
  heldoutItems: readItems("heldout"),
  claudeResults: readResults("heldout", "claude"),
  gptResults: readResults("heldout", "gpt"),
  runs: [],
  sampled: rechecks(sections).checked,
  words: { book: 100, all: 1000 },
  goBar,
  notes: "## Driver's notes\n\nNote sentinel.",
  seed: 1,
  date: "2026-01-01",
  ...over,
});

const blocking: Flag = { type: "changed", detail: "a | b", origin: "gpt", status: "open" };

function withStatus(status: SectionState["status"], flagged = false): SectionState {
  const s = verifiedSection();
  s.status = status;
  s.gpt = [
    {
      milestone: 1,
      text_hash: s.text_hash ?? "",
      model: "m",
      verdict: flagged ? "flags" : "pass",
      flags: flagged ? [blocking] : [],
      packet_hash: "p",
      date: "2026-01-01",
    },
  ];
  return s;
}

const row = (report: string, item: string) =>
  report.split("\n").find((l) => l.startsWith(`| ${item}`)) ?? "";

describe("report statistics", () => {
  test("the one-sided 95% bound matches the closed forms and a published value", () => {
    expect(upperBound95(0, 10)).toBeCloseTo(1 - 0.05 ** (1 / 10), 6);
    expect(upperBound95(9, 10)).toBeCloseTo(0.95 ** (1 / 10), 6);
    expect(upperBound95(10, 10)).toBe(1);
    expect(upperBound95(1, 20)).toBeCloseTo(0.2161, 4);
  });

  test("a control still counts after its section has left the verified group", () => {
    const results = readResults("heldout", "claude");
    const s = recordedScore(readItems("heldout"), results);
    expect(s.controls).toBe(results.filter((r) => r.type === null).length);
    expect(s.missing).toEqual([]);
  });

  test("a section's first GPT pass counts, not a later one", () => {
    const s = withStatus("gpt_verified", true);
    s.gpt.push({ ...(s.gpt[0] as (typeof s.gpt)[number]), verdict: "pass", flags: [] });
    expect(firstPass([s]).flagged).toHaveLength(1);
  });

  test("cost is unknown when any call in the group did not report one", () => {
    const call = {
      ts: "",
      role: "checker",
      section: "x",
      packet_hash: "",
      model: null,
      effort: "high",
      purpose: "loop",
      durationMs: 60_000,
      attempts: 1,
      outcome: "ok",
    } as const;
    const usage = {
      inputTokens: 1,
      outputTokens: 2,
      cachedInputTokens: 3,
      cacheCreationInputTokens: 4,
      costUsd: 0.5,
    };
    const priced = usageRows([
      { ...call, usage },
      { ...call, usage },
    ]);
    expect(priced).toMatchObject([
      { calls: 2, inputTokens: 16, outputTokens: 4, costUsd: 1, minutes: 2 },
    ]);
    expect(
      usageRows([
        { ...call, usage },
        { ...call, usage: null },
      ])[0]?.costUsd,
    ).toBeNull();
  });

  test("the reading sample is reproducible and holds only sections that ship modern text", () => {
    const pick = pickShipped(sections, 10, 7);
    expect(pick).toHaveLength(10);
    expect(pick.every((s) => s.status === "gpt_verified")).toBe(true);
    expect(pickShipped(sections, 10, 7).map((s) => s.id)).toEqual(pick.map((s) => s.id));
  });
});

describe("pilotReport", () => {
  test("covers every go-bar item and report item in the spec", () => {
    const report = pilotReport(input());
    for (const item of [
      "Held-out mutation catch rate, Claude checker",
      "Held-out mutation catch rate, GPT",
      "False positives on unmutated sections",
      "First-pass GPT blocking flags",
      "Sample re-check disagreement",
      "Sections shipping modern text",
      "`pipeline_error` at the end",
      "Confirmed reader meaning reports",
    ]) {
      expect(row(report, item)).not.toBe("");
    }
    for (const text of [
      "Checker calls per section",
      "**Withheld:**",
      "Every first-pass GPT flag",
      "withdrawn after a modernizer note",
      "upper 95% bound",
      "Projected for the whole commentary (× 10.0)",
      "Usage-limit or CLI stops",
      "Short of that: `question_to_statement`",
      "had also passed a Claude sample re-check",
      "same-family limitation",
      "Note sentinel.",
    ]) {
      expect(report).toContain(text);
    }
    expect(report.match(/^### John/gm)).toHaveLength(10);
  });

  test("is provisional while a section waits for GPT, and final once none does", () => {
    const waiting = pilotReport(
      input({ sections: [withStatus("gpt_verified"), withStatus("agent_verified", true)] }),
    );
    expect(waiting).toContain("**Provisional.** 1 section");
    expect(row(waiting, "Sections shipping modern text")).toContain("between 50.0% and 100.0%");
    expect(waiting).toContain("a \\| b");

    const done = pilotReport(input({ sections: [withStatus("gpt_verified")] }));
    expect(done).not.toContain("Provisional");
    expect(row(done, "Sections shipping modern text")).toEndWith("| Met |");
  });

  test("a sampled section with no recorded re-check is not reported as met", () => {
    const report = pilotReport(input({ sampled: rechecks(sections).checked + 1 }));
    expect(row(report, "Sample re-check disagreement")).toContain("Missed");
  });
});

test("datedViews lists exactly the tagged sections, with their originals", () => {
  const tagged = sections.filter((s) => s.tags.includes("dated_view"));
  const out = datedViews(input());
  expect(out.match(/^### /gm)).toHaveLength(tagged.length);
  for (const s of tagged) expect(out).toContain(s.original_text);
});
