// End-to-end tests of the per-section loop with stub role outputs: record, code checks, settle,
// re-checks, GPT-flag cycles, and the state invariants after every step.
import { describe, expect, test } from "bun:test";
import { readGlossaries } from "../src/glossary/check.ts";
import { invariantProblems } from "../src/pipeline/invariants.ts";
import { checkerPacket, extractorPacket, modernizerPacket } from "../src/pipeline/packet.ts";
import {
  OutputRejectedError,
  type RecordContext,
  recordCheck,
  recordExtraction,
  recordModernization,
  recordRecheck,
} from "../src/pipeline/record.ts";
import { ROLE_TOOL, ROLES, readRole } from "../src/pipeline/roles.ts";
import { nextStep, pipelineError, reset, settle } from "../src/pipeline/settle.ts";
import { locate } from "../src/pipeline/store.ts";
import type { SectionState } from "../src/types.ts";
import { validateSection } from "../src/validate.ts";
import { pristine, verifiedSection } from "./support.ts";

const g = readGlossaries();
const ctx: RecordContext = {
  glossaries: g,
  glossaryHash: "g1",
  roleVersion: "test.v1",
  model: "test-model",
  now: "2026-12-14T00:00:00Z",
  isName: () => false,
};
const limits = { checkerRounds: 5, codeBlockedInARow: 3 };

const fresh = (): SectionState => pristine(locate("John.1.6-John.1.14").state);

function valid(s: SectionState) {
  expect([...validateSection(s), ...invariantProblems(s)]).toEqual([]);
}

const extraction = (s: SectionState, strength = "none") => ({
  packet_hash: extractorPacket(s).hash,
  ideas: [
    {
      text: "John the Baptist came to bear witness concerning Jesus.",
      modality: "assertion",
      strength: "none",
      referents: ["John the Baptist", "Jesus"],
      sentences: [0],
    },
    {
      text: "Nothing more fully shows the darkness of men's minds than that the Light needed a witness.",
      modality: "assertion",
      strength,
      referents: ["men"],
      sentences: [1],
    },
  ],
  quote_spans: ["Christ was the true Light", "a phrase Henry never wrote"],
});

function extracted(): SectionState {
  const s = fresh();
  recordExtraction(s, extraction(s), ctx);
  recordExtraction(s, extraction(s, "more fully"), ctx);
  return s;
}

const draft = (s: SectionState, text = s.original_text, notes: object[] = []) => ({
  packet_hash: modernizerPacket(s, g).hash,
  modern_heading: "",
  modern_text: text,
  flag_notes: notes,
  typo_notes: "",
  cannot_modernize: "",
});

function verdict(s: SectionState, flagged: number[] = [], rulings = true, recheck = false) {
  return {
    packet_hash: checkerPacket(s, g, recheck).hash,
    judgments: s.ideas.map((i) => ({
      idea: i.n,
      verdict: flagged.includes(i.n) ? "weakened" : "same",
      detail: flagged.includes(i.n) ? "dropped 'more fully'" : "",
    })),
    added: [],
    disputed_rulings: rulings
      ? s.ideas
          .filter((i) => i.disputed && !i.ruling)
          .map((i) => ({
            idea: i.n,
            modality: i.modality,
            strength: "more fully",
            note: "Henry's words",
          }))
      : [],
    warning_rulings: s.code_checks
      .filter((c) => c.result === "warn")
      .map((c) => ({ check: c.check, ruling: "accepted", detail: "fine" })),
    voice: "",
    dated_view: false,
  };
}

describe("extraction and ledger", () => {
  test("two extractions reconcile into a ledger with disputes and extra quotation spans", () => {
    const s = extracted();
    expect(s.extractions.map((e) => e.by)).toEqual(["extractor_1", "extractor_2"]);
    expect(s.ideas).toHaveLength(2);
    expect(s.ideas[1]?.disputed).toBe(true);
    expect(s.ideas[1]?.alternative?.strength).toBe("more fully");
    expect(s.quotes.map((q) => q.span)).toContain("Christ was the true Light");
    expect(s.quotes.map((q) => q.span)).not.toContain("a phrase Henry never wrote");
    expect(nextStep(s)).toBe("modernize");
    valid(s);
  });

  test("rejects a stale packet hash, a third extraction, and bad sentence indices", () => {
    const s = fresh();
    expect(() => recordExtraction(s, { ...extraction(s), packet_hash: "x" }, ctx)).toThrow(
      /different packet/,
    );
    const bad = extraction(s);
    bad.ideas[0] = { ...(bad.ideas[0] as (typeof bad.ideas)[0]), sentences: [99] };
    expect(() => recordExtraction(s, bad, ctx)).toThrow(/cites sentences/);
    const done = extracted();
    expect(() => recordExtraction(done, extraction(done), ctx)).toThrow(/already recorded/);
  });

  test("a reply problem is OutputRejectedError and a state precondition is not", () => {
    const s = fresh();
    const rejected = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return error instanceof OutputRejectedError;
      }
      throw new Error("expected a throw");
    };
    expect(rejected(() => recordExtraction(s, { packet_hash: "x" }, ctx))).toBe(true);
    expect(rejected(() => recordExtraction(s, { ...extraction(s), packet_hash: "x" }, ctx))).toBe(
      true,
    );
    const bad = extraction(s);
    bad.ideas[0] = { ...(bad.ideas[0] as (typeof bad.ideas)[0]), sentences: [99] };
    expect(rejected(() => recordExtraction(s, bad, ctx))).toBe(true);
    const done = extracted();
    expect(rejected(() => recordExtraction(done, extraction(done), ctx))).toBe(false);
    const empty = draft(done);
    empty.modern_text = " ";
    expect(rejected(() => recordModernization(done, empty, ctx))).toBe(true);
    recordModernization(done, draft(done), ctx);
    expect(rejected(() => recordCheck(done, verdict(done, [], false), ctx))).toBe(true);
    const checked = structuredClone(done);
    checked.rounds = [];
    expect(rejected(() => recordCheck(checked, verdict(done), ctx))).toBe(false);
  });

  test("rejects malformed output", () => {
    const s = fresh();
    expect(() => recordExtraction(s, { packet_hash: extractorPacket(s).hash }, ctx)).toThrow(
      /malformed/,
    );
  });
});

describe("the loop", () => {
  test("flag, note, withdrawal, pass, settle", () => {
    const s = extracted();
    recordModernization(s, draft(s), ctx);
    expect(s.rounds).toHaveLength(1);
    expect(s.code_checks.filter((c) => c.result === "fail")).toEqual([]);
    expect(nextStep(s)).toBe("check");

    // The checker must rule on the disputed idea.
    expect(() => recordCheck(s, verdict(s, [], false), ctx)).toThrow(/disputed/);
    recordCheck(s, verdict(s, [2]), ctx);
    expect(s.rounds[0]?.check?.verdict).toBe("flags");
    expect(s.ideas[1]?.ruling?.strength).toBe("more fully");
    expect(nextStep(s)).toBe("modernize");
    const revise = modernizerPacket(s, g).body as {
      task: string;
      previous: { open_flags: unknown[] };
    };
    expect(revise.task).toBe("revise");
    expect(revise.previous.open_flags).toHaveLength(1);

    recordModernization(
      s,
      draft(s, s.original_text, [{ type: "weakened", idea: 2, note: "kept" }]),
      ctx,
    );
    const packetText = checkerPacket(s, g).text;
    expect(packetText).toContain("modernizer_notes_claims_not_evidence");
    expect(packetText).not.toContain("You may not");
    recordCheck(s, verdict(s), ctx);
    expect(s.rounds[0]?.check?.flags[0]?.status).toBe("withdrawn_after_note");

    const result = settle(s, limits, ctx.now);
    expect(result.status).toBe("agent_verified");
    expect(s.modern_text).toBe(s.original_text);
    expect(s.text_hash).toHaveLength(64);
    expect(s.ai_modernized).toBe(true);
    expect(nextStep(s)).toBe("await_gpt");
    expect(() => modernizerPacket(s, g)).toThrow(/nothing to modernize/);
    valid(s);
  });

  test("a blocking code failure skips the checker; three in a row withholds", () => {
    const s = extracted();
    const noRef = s.original_text.replace(/1Pe 1:23/, "");
    recordModernization(s, draft(s, noRef), ctx);
    expect(s.rounds[0]?.check).toBeNull();
    expect(() => checkerPacket(s, g)).toThrow(/back to the modernizer/);
    const body = modernizerPacket(s, g).body as {
      previous: { code_check_failures: { check: string }[] };
    };
    expect(body.previous.code_check_failures.map((c) => c.check)).toEqual(["references"]);
    recordModernization(s, draft(s, noRef), ctx);
    expect(settle(s, limits, ctx.now).status).toBe("unprocessed");
    recordModernization(s, draft(s, noRef), ctx);
    expect(settle(s, limits, ctx.now).status).toBe("withheld");
    expect(s.withheld_reason).toMatch(/blocking code checks/);
    expect(s.modern_text).toBeNull();
    valid(s);
  });

  test("the round cap withholds with the open flags recorded", () => {
    const s = extracted();
    for (let i = 0; i < 5; i++) {
      recordModernization(s, draft(s), ctx);
      recordCheck(s, verdict(s, [1]), ctx);
      expect(settle(s, limits, ctx.now).status).toBe(i < 4 ? "unprocessed" : "withheld");
    }
    expect(s.withheld_reason).toMatch(/round limit reached \(5 checks\); 1 open flag/);
    valid(s);
  });

  test("an ambiguity the modernizer will not resolve withholds the section", () => {
    const s = extracted();
    recordModernization(s, { ...draft(s, ""), cannot_modernize: "Idea 2 could mean either." }, ctx);
    expect(s.status).toBe("withheld");
    expect(s.withheld_reason).toMatch(/could mean either/);
    valid(s);
  });

  test("a failed sample re-check sends the section back into the loop", () => {
    const s = extracted();
    recordModernization(s, draft(s), ctx);
    recordCheck(s, verdict(s), ctx);
    settle(s, limits, ctx.now);
    recordRecheck(s, verdict(s, [1], true, true), ctx);
    expect(s.rounds.at(-1)?.kind).toBe("recheck");
    expect(s.status).toBe("unprocessed");
    expect(nextStep(s)).toBe("modernize");
    expect(
      (modernizerPacket(s, g).body as { previous: { open_flags: unknown[] } }).previous.open_flags,
    ).toHaveLength(1);
    valid(s);
  });

  test("a GPT flag starts a new cycle the checker cannot close", () => {
    const s = extracted();
    recordModernization(s, draft(s), ctx);
    recordCheck(s, verdict(s), ctx);
    settle(s, limits, ctx.now);
    s.status = "gpt_flagged";
    s.gpt.push({
      milestone: 1,
      text_hash: s.text_hash ?? "",
      model: "gpt-test",
      verdict: "flags",
      flags: [],
      packet_hash: "p",
      date: ctx.now,
    });
    s.external_flags.push({
      type: "changed",
      idea: 1,
      detail: "GPT: witness",
      origin: "gpt",
      status: "open",
    });
    const body = modernizerPacket(s, g).body as {
      task: string;
      previous: { open_flags: { from: string }[] };
    };
    expect(body.task).toBe("revise");
    expect(body.previous.open_flags[0]?.from).toBe("outside reviewer");
    recordModernization(s, draft(s, `${s.original_text} `), ctx);
    expect(s.rounds.at(-1)?.cycle).toBe(1);
    expect(nextStep(s)).toBe("check");
    expect(checkerPacket(s, g).text).toContain("outside_flags_you_cannot_close");
    recordCheck(s, verdict(s), ctx);
    expect(settle(s, limits, ctx.now).status).toBe("agent_verified");
    expect(s.external_flags[0]?.status).toBe("open");
    valid(s);
  });

  test("pipeline error and reset", () => {
    const s = extracted();
    pipelineError(s, "checker output malformed 3 times");
    expect(s.status).toBe("withheld");
    expect(s.tags).toContain("pipeline_error");
    valid(s);
    reset(s, "modernize");
    expect(s.status).toBe("unprocessed");
    expect(s.tags).not.toContain("pipeline_error");
    expect(s.ideas).toHaveLength(2);
    reset(s, "extract");
    expect(s.ideas).toHaveLength(0);
    expect(s.quotes.every((q) => q.source === "code")).toBe(true);
    expect(nextStep(s)).toBe("extract");
    valid(s);
  });
});

describe("cannot_modernize", () => {
  test("withholds a gpt_flagged section that has text and leaves a valid state", () => {
    const s = verifiedSection();
    s.status = "gpt_flagged";
    s.gpt.push({
      milestone: 1,
      text_hash: s.text_hash ?? "",
      model: "gpt-test",
      verdict: "flags",
      flags: [],
      packet_hash: "p",
      date: ctx.now,
    });
    s.external_flags.push({
      type: "changed",
      idea: 1,
      detail: "GPT: witness",
      origin: "gpt",
      status: "open",
    });
    expect(s.modern_text).not.toBeNull();
    recordModernization(
      s,
      {
        packet_hash: modernizerPacket(s, g).hash,
        modern_heading: "",
        modern_text: "",
        flag_notes: [],
        typo_notes: "",
        cannot_modernize: "The original is too corrupt to read.",
      },
      ctx,
    );
    expect(s.status as string).toBe("withheld");
    expect(s.withheld_reason).toBe("modernizer: The original is too corrupt to read.");
    expect(s.modern_text).toBeNull();
    expect(s.text_hash).toBeNull();
    valid(s);
  });
});

describe("role files", () => {
  test("every role has a version, a model, and only the allowed role tool", () => {
    for (const role of ROLES) {
      const r = readRole(role);
      expect(r.version).toMatch(/\.v\d+$/);
      expect(r.model).toBeTruthy();
      expect(r.tools).toEqual([ROLE_TOOL]);
    }
  });
});

describe("state invariants", () => {
  test("every John state file satisfies the invariants", async () => {
    const { bookSections } = await import("../src/pipeline/store.ts");
    const problems = bookSections("John").flatMap(({ state }) =>
      [...validateSection(state), ...invariantProblems(state)].map((p) => `${state.id}: ${p}`),
    );
    expect(problems).toEqual([]);
  });
});
