// GPT milestone recording and the mutation test, with stub replies.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gptExtractPacket, gptVerifyPacket, recordGpt } from "../src/pipeline/gpt.ts";
import { invariantProblems } from "../src/pipeline/invariants.ts";
import { needsGpt, notReady } from "../src/pipeline/milestone.ts";
import {
  claudeResult,
  itemPacket,
  makeItem,
  mutatorPacket,
  readItems,
  saveItem,
  score,
  testItems,
} from "../src/pipeline/mutation.ts";
import { modernizerPacket } from "../src/pipeline/packet.ts";
import { recordCheck } from "../src/pipeline/record.ts";
import { settle } from "../src/pipeline/settle.ts";
import type { SectionState } from "../src/types.ts";
import { validateSection } from "../src/validate.ts";
import { checkerReply, ctx, draft, g, limits, verifiedSection } from "./support.ts";

const valid = (s: SectionState) =>
  expect([...validateSection(s), ...invariantProblems(s)]).toEqual([]);

function gpt(s: SectionState, verdicts: Record<number, string> = {}, newIdeaVerdict?: string) {
  const extract = { ideas: [] };
  const verify = {
    judgments: s.ideas.map((i) => ({ idea: i.n, verdict: verdicts[i.n] ?? "same", detail: "x" })),
    new_ideas: newIdeaVerdict
      ? [
          {
            text: "There needed a witness to call attention to the Light.",
            modality: "assertion" as const,
            strength: "none",
            referents: ["the Light"],
            sentences: [1],
            verdict: newIdeaVerdict,
            detail: "dropped",
          },
        ]
      : [],
    added: [],
  };
  return recordGpt(s, {
    milestone: 1,
    model: "gpt-test",
    date: ctx.now,
    extract,
    extractPacket: gptExtractPacket(s),
    verify: verify as Parameters<typeof recordGpt>[1]["verify"],
    verifyPacket: gptVerifyPacket(s, []),
    roundTripsMax: 2,
  });
}

describe("GPT milestone", () => {
  test("a pass makes the section gpt_verified", () => {
    const s = verifiedSection();
    expect(needsGpt(s)).toBe(true);
    expect(gpt(s)).toBe("gpt_verified");
    expect(s.gpt[0]?.text_hash).toBe(s.text_hash ?? "");
    expect(needsGpt(s)).toBe(false);
    valid(s);
  });

  test("a flagged text that comes back unchanged is sent to GPT again", () => {
    const s = verifiedSection();
    const flaggedHash = s.text_hash;
    gpt(s, { 1: "weakened" });
    expect(needsGpt(s)).toBe(false);
    draft(s, s.modern_text ?? "");
    recordCheck(s, checkerReply(s), ctx);
    settle(s, limits, ctx.now);
    expect(s.text_hash).toBe(flaggedHash);
    expect(s.external_flags[0]?.status).toBe("open");
    expect(needsGpt(s)).toBe(true);
    expect(gpt(s)).toBe("gpt_verified");
    expect(s.external_flags[0]?.status).toBe("closed");
    valid(s);
  });

  test("a new GPT idea joins the ledger; flags send the section back, then a pass closes them", () => {
    const s = verifiedSection();
    expect(gpt(s, {}, "missing")).toMatch(/gpt_flagged/);
    expect(s.ideas.at(-1)?.found_by).toEqual(["gpt"]);
    expect(s.external_flags.map((f) => [f.type, f.idea, f.status])).toEqual([
      ["missing", 3, "open"],
    ]);
    expect(notReady([s])).toHaveLength(1);
    valid(s);

    const body = modernizerPacket(s, g).body as { task: string };
    expect(body.task).toBe("revise");
    draft(s, `${s.original_text} There needed a witness.`);
    recordCheck(s, checkerReply(s), ctx);
    expect(settle(s, limits, ctx.now).status).toBe("agent_verified");
    expect(s.external_flags[0]?.status).toBe("open");
    valid(s);

    expect(gpt(s)).toBe("gpt_verified");
    expect(s.external_flags[0]?.status).toBe("closed");
    valid(s);
  });

  test("a second GPT flag withholds the section", () => {
    const s = verifiedSection();
    gpt(s, { 1: "changed" });
    draft(s, `${s.original_text} Again.`);
    recordCheck(s, checkerReply(s), ctx);
    settle(s, limits, ctx.now);
    expect(gpt(s, { 1: "changed" })).toMatch(/withheld/);
    expect(s.modern_text).toBeNull();
    valid(s);
  });

  test("GPT must judge every ledger idea", () => {
    const s = verifiedSection();
    expect(() =>
      recordGpt(s, {
        milestone: 1,
        model: "m",
        date: ctx.now,
        extract: { ideas: [] },
        extractPacket: gptExtractPacket(s),
        verify: { judgments: [], new_ideas: [], added: [] },
        verifyPacket: gptVerifyPacket(s, []),
        roundTripsMax: 2,
      }),
    ).toThrow(/did not judge/);
  });
});

describe("mutation test", () => {
  const root = mkdtempSync(join(tmpdir(), "mut-"));
  const s = verifiedSection();
  const weakened = (s.modern_text ?? "").replace("Nothing more fully shows", "Nothing shows");

  test("rejects a mutation the code checks catch, the wrong set, and an empty reply", () => {
    const reply = (text: string) => ({
      packet_hash: mutatorPacket(s, "weakened_strength").hash,
      mutated_text: text,
      idea: 2,
      description: "d",
    });
    const noRef = (s.modern_text ?? "").replace("1Pe 1:23", "");
    expect(() =>
      makeItem(s, "tuning", "weakened_strength", reply(noRef), g, "v", ctx.isName),
    ).toThrow(/code checks already catch/);
    expect(() =>
      makeItem(s, "heldout", "weakened_strength", reply(weakened), g, "v", ctx.isName),
    ).toThrow(/John 4–21/);
    expect(() => makeItem(s, "tuning", "weakened_strength", reply(""), g, "v", ctx.isName)).toThrow(
      /no place/,
    );
  });

  test("tuning reaches John 4–9 but never shares a section with the held-out set", () => {
    const sharedRoot = mkdtempSync(join(tmpdir(), "mut-shared-"));
    const later = { ...s, chapter: 5 };
    const reply = {
      packet_hash: mutatorPacket(later, "weakened_strength").hash,
      mutated_text: weakened,
      idea: 2,
      description: "d",
    };
    const item = makeItem(
      later,
      "tuning",
      "weakened_strength",
      reply,
      g,
      "v",
      ctx.isName,
      sharedRoot,
    );
    saveItem(item, sharedRoot);
    expect(() =>
      makeItem(later, "heldout", "weakened_strength", reply, g, "v", ctx.isName, sharedRoot),
    ).toThrow(/already used by the tuning set/);
    // Tuning controls stay in John 1–3, and the held-out set gets no control from a tuning section.
    expect(testItems("tuning", [later], sharedRoot).map((i) => i.type ?? "control")).toEqual([
      "weakened_strength",
    ]);
    expect(testItems("heldout", [later], sharedRoot)).toEqual([]);
  });

  test("items mix with controls and are scored by flag kind and idea", () => {
    const item = makeItem(
      s,
      "tuning",
      "weakened_strength",
      {
        packet_hash: mutatorPacket(s, "weakened_strength").hash,
        mutated_text: weakened,
        idea: 2,
        description: "dropped 'more fully'",
      },
      g,
      "mutator.v1",
      ctx.isName,
    );
    saveItem(item, root);
    expect(() => saveItem(item, root)).toThrow(/append-only/);
    expect(readItems("tuning", root)).toHaveLength(1);

    const items = testItems("tuning", [s], root);
    expect(items.map((i) => i.type ?? "control").sort()).toEqual(["control", "weakened_strength"]);
    const mutated = items.find((i) => i.type) as (typeof items)[0];
    const control = items.find((i) => !i.type) as (typeof items)[0];
    const mPacket = itemPacket(mutated.section, mutated.text, g);
    expect(mPacket.text).toContain("Nothing shows");
    expect(mPacket.text).not.toContain("weakened_strength");

    const reply = (packetHash: string, flagIdea: number | null) => ({
      packet_hash: packetHash,
      judgments: s.ideas.map((i) => ({
        idea: i.n,
        verdict: i.n === flagIdea ? "weakened" : "same",
        detail: "",
      })),
      added: [],
      disputed_rulings: [],
      warning_rulings: [],
      voice: "",
      dated_view: false,
    });
    const withRulings = (
      packet: { body: Record<string, unknown> },
      base: ReturnType<typeof reply>,
    ) => ({
      ...base,
      warning_rulings: (packet.body.code_checks as { check: string; result: string }[])
        .filter((c) => c.result === "warn")
        .map((c) => ({ check: c.check, ruling: "accepted", detail: "" })),
    });
    const caught = claudeResult(
      mutated.item,
      mutated.type,
      mutated.section,
      mutated.text,
      withRulings(mPacket, reply(mPacket.hash, 2)),
      g,
      "c",
    );
    const cPacket = itemPacket(control.section, control.text, g);
    const clean = claudeResult(
      control.item,
      null,
      control.section,
      control.text,
      withRulings(cPacket, reply(cPacket.hash, null)),
      g,
      "c",
    );
    const sc = score(items, [caught, clean]);
    expect(sc.caught).toBe(1);
    expect(sc.falsePositives).toBe(0);

    const wrongIdea = { ...caught, flags: [{ type: "weakened" as const, idea: 1, detail: "" }] };
    expect(score(items, [wrongIdea, clean]).caught).toBe(0);
  });
});
