// Helpers that drive a real section through the loop with stub role replies.
import { readGlossaries } from "../src/glossary/check.ts";
import { checkerPacket, extractorPacket, modernizerPacket } from "../src/pipeline/packet.ts";
import {
  type RecordContext,
  recordCheck,
  recordExtraction,
  recordModernization,
} from "../src/pipeline/record.ts";
import { reset, settle } from "../src/pipeline/settle.ts";
import { locate } from "../src/pipeline/store.ts";
import type { SectionState } from "../src/types.ts";

export const g = readGlossaries();
export const ctx: RecordContext = {
  glossaries: g,
  glossaryHash: "g1",
  roleVersion: "test.v1",
  model: "test-model",
  now: "2026-12-14T00:00:00Z",
  isName: () => false,
};
export const limits = { checkerRounds: 5, codeBlockedInARow: 3 };

const idea = (text: string, sentences: number[]) => ({
  text,
  modality: "assertion",
  strength: "none",
  referents: [],
  sentences,
});

/** A copy of a section as ingest wrote it, whatever the pipeline has since recorded in data/. */
export function pristine(s: SectionState): SectionState {
  const copy = structuredClone(s);
  reset(copy, "extract");
  // Ingest writes no tags; every tag on disk was added by the pipeline.
  copy.tags = [];
  // reset() keeps GPT results and external flags across reruns; ingest writes neither.
  copy.gpt = [];
  copy.external_flags = [];
  copy.provenance = {
    ...copy.provenance,
    role_versions: {},
    prompt_versions: {},
    glossary_hash: null,
    modernizer_model: null,
    checker_model: null,
    gpt_model: null,
    generated_at: null,
  };
  return copy;
}

/** A section with a two-idea ledger and no disputes. */
export function extracted(id = "John.1.6-John.1.14"): SectionState {
  const s = pristine(locate(id).state);
  const reply = () => ({
    packet_hash: extractorPacket(s).hash,
    ideas: [idea("John came to bear witness to Jesus.", [0]), idea("Men's minds are dark.", [1])],
    quote_spans: [],
  });
  recordExtraction(s, reply(), ctx);
  recordExtraction(s, reply(), ctx);
  return s;
}

export function draft(s: SectionState, text = s.original_text) {
  recordModernization(
    s,
    {
      packet_hash: modernizerPacket(s, g).hash,
      modern_heading: "",
      modern_text: text,
      flag_notes: [],
      typo_notes: "",
      cannot_modernize: "",
    },
    ctx,
  );
}

export function checkerReply(s: SectionState, flagged: number[] = [], recheck = false) {
  return {
    packet_hash: checkerPacket(s, g, recheck).hash,
    judgments: s.ideas.map((i) => ({
      idea: i.n,
      verdict: flagged.includes(i.n) ? "changed" : "same",
      detail: "",
    })),
    added: [],
    disputed_rulings: [],
    warning_rulings: s.code_checks
      .filter((c) => c.result === "warn")
      .map((c) => ({ check: c.check, ruling: "accepted", detail: "fine" })),
    voice: "",
    dated_view: false,
  };
}

/** Runs a section to agent_verified with the original text as its "modern" text. */
export function verifiedSection(id?: string, text?: string): SectionState {
  const s = extracted(id);
  draft(s, text);
  recordCheck(s, checkerReply(s), ctx);
  settle(s, limits, ctx.now);
  if (s.status !== "agent_verified") throw new Error(`setup failed: ${s.status}`);
  return s;
}
