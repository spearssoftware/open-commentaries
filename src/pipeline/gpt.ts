// The GPT cross-check at milestones (spec "Milestones and the GPT cross-check"). GPT extracts its
// own ideas, then verifies the modern text against the original, its ideas, and the ledger.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonSchema } from "../models/schema.ts";
import type { ExtractedIdea, Flag, FlagType, IdeaVerdict, SectionState } from "../types.ts";
import { FLAG_TYPES, IDEA_VERDICTS, MODALITIES } from "../types.ts";
import { quoteSpans } from "./checks.ts";
import { isBlocking, makePacket, type Packet } from "./packet.ts";
import { ROOT } from "./roles.ts";
import { withhold } from "./settle.ts";

export const GPT_PROMPTS = { extract: "gpt-extract.v1", verify: "gpt-verify.v1" } as const;

export function gptPrompt(name: keyof typeof GPT_PROMPTS, root = ROOT): string {
  return readFileSync(join(root, "prompts", `${GPT_PROMPTS[name]}.md`), "utf8");
}

const str: JsonSchema = { type: "string" };
const obj = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const ideaFields = {
  text: str,
  modality: { type: "string", enum: [...MODALITIES] } as JsonSchema,
  strength: str,
  referents: { type: "array", items: str } as JsonSchema,
  sentences: { type: "array", items: { type: "integer" } } as JsonSchema,
};
const verdict: JsonSchema = { type: "string", enum: [...IDEA_VERDICTS] };

export const GPT_EXTRACT_SCHEMA: JsonSchema = obj({
  ideas: { type: "array", items: obj(ideaFields) },
});
export const GPT_VERIFY_SCHEMA: JsonSchema = obj({
  judgments: { type: "array", items: obj({ idea: { type: "integer" }, verdict, detail: str }) },
  new_ideas: { type: "array", items: obj({ ...ideaFields, verdict, detail: str }) },
  added: { type: "array", items: str },
});

export interface GptExtractOutput {
  ideas: ExtractedIdea[];
}
export interface GptVerifyOutput {
  judgments: { idea: number; verdict: IdeaVerdict; detail: string }[];
  new_ideas: (ExtractedIdea & { verdict: IdeaVerdict; detail: string })[];
  added: string[];
}

const numbered = (sentences: string[]) => sentences.map((text, i) => ({ i, text }));

export function gptExtractPacket(s: SectionState): Packet {
  return makePacket({
    section: s.id,
    original_sentences: numbered(s.original_sentences),
  });
}

/** The verify input. `text` defaults to the section's settled text (mutation items pass their own). */
export function gptVerifyPacket(
  s: SectionState,
  yourIdeas: ExtractedIdea[],
  text = s.modern_text ?? "",
  heading = s.modern_heading,
): Packet {
  return makePacket({
    section: s.id,
    original_sentences: numbered(s.original_sentences),
    quotations: quoteSpans(s),
    ledger: s.ideas.map((i) => ({
      n: i.n,
      text: i.text,
      modality: i.ruling?.modality ?? i.modality,
      strength: i.ruling?.strength ?? i.strength,
      referents: i.referents,
      sentences: i.sentences,
    })),
    your_ideas: yourIdeas,
    modern_heading: heading,
    modern_text: text,
    code_checks: s.code_checks.map((c) => ({ check: c.check, result: c.result, detail: c.detail })),
  });
}

/** Checks that GPT judged every ledger idea once. Throws on a gap, so the call is retried. */
export function checkCoverage(s: SectionState, out: GptVerifyOutput): void {
  const want = s.ideas.map((i) => i.n);
  const got = out.judgments.map((j) => j.idea);
  const missing = want.filter((n) => !got.includes(n));
  if (missing.length) throw new Error(`GPT did not judge idea(s) ${missing.join(", ")}`);
}

/** Flags from a GPT verify reply; new ideas are numbered after the ledger's last idea. */
export function gptFlags(s: SectionState, out: GptVerifyOutput, firstNew: number): Flag[] {
  const flag = (type: FlagType, detail: string, idea?: number): Flag => ({
    type,
    ...(idea ? { idea } : {}),
    detail,
    origin: "gpt",
    status: "open",
  });
  const known = new Set(s.ideas.map((i) => i.n));
  return [
    ...out.judgments
      .filter((j) => j.verdict !== "same" && known.has(j.idea))
      .map((j) => flag(j.verdict as FlagType, j.detail, j.idea)),
    ...out.new_ideas
      .map((idea, k) => ({ idea, n: firstNew + k }))
      .filter(({ idea }) => idea.verdict !== "same")
      .map(({ idea, n }) => flag(idea.verdict as FlagType, idea.detail || idea.text, n)),
    ...out.added.map((a) => flag("added", a)),
  ].filter((f) => (FLAG_TYPES as readonly string[]).includes(f.type));
}

export interface GptRecord {
  milestone: number;
  model: string;
  date: string;
  extract: GptExtractOutput;
  extractPacket: Packet;
  verify: GptVerifyOutput;
  verifyPacket: Packet;
  roundTripsMax: number;
}

/**
 * Writes one GPT pass into state. A pass closes every open outside flag and makes the section
 * gpt_verified; flags make it gpt_flagged, or withheld once GPT has flagged it `roundTripsMax`
 * times.
 */
export function recordGpt(s: SectionState, r: GptRecord): string {
  if (s.status !== "agent_verified" || !s.text_hash) {
    throw new Error(`${s.id}: GPT verifies agent_verified sections only (status ${s.status})`);
  }
  checkCoverage(s, r.verify);
  const firstNew = Math.max(0, ...s.ideas.map((i) => i.n)) + 1;
  const flags = gptFlags(s, r.verify, firstNew);
  s.extractions.push({
    by: "gpt",
    packet_hash: r.extractPacket.hash,
    role_version: GPT_PROMPTS.extract,
    ideas: r.extract.ideas,
    quote_spans: [],
  });
  r.verify.new_ideas.forEach(({ verdict: _v, detail: _d, ...idea }, k) => {
    s.ideas.push({ ...idea, n: firstNew + k, found_by: ["gpt"], disputed: false });
  });
  const blocking = flags.filter(isBlocking);
  s.gpt.push({
    milestone: r.milestone,
    text_hash: s.text_hash,
    model: r.model,
    verdict: blocking.length ? "flags" : "pass",
    flags,
    packet_hash: r.verifyPacket.hash,
    date: r.date,
  });
  s.provenance.gpt_model = r.model;
  s.provenance.prompt_versions = { ...GPT_PROMPTS };
  if (!blocking.length) {
    for (const f of s.external_flags) if (f.status === "open") f.status = "closed";
    s.status = "gpt_verified";
    return "gpt_verified";
  }
  s.external_flags.push(...blocking);
  const flagged = s.gpt.filter((p) => p.verdict === "flags").length;
  if (flagged >= r.roundTripsMax) {
    withhold(s, `GPT flagged it ${flagged} times; ${blocking.length} open outside flag(s)`);
    return `withheld: ${s.withheld_reason}`;
  }
  s.status = "gpt_flagged";
  return `gpt_flagged: ${blocking.length} flag(s)`;
}
