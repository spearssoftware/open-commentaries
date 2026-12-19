// Writes a role's validated output into section state (`just record`). Each function checks the
// output's schema and that its packet hash matches the packet code would build from current
// state, so a result made from a stale or hand-edited packet is rejected.
import type { Glossaries } from "../glossary/check.ts";
import { MalformedOutputError } from "../models/runner.ts";
import { validateJson } from "../models/schema.ts";
import type {
  ExtractedIdea,
  Flag,
  FlagType,
  IdeaVerdict,
  Modality,
  RoundNote,
  SectionState,
} from "../types.ts";
import { runCodeChecks } from "./checks.ts";
import { reconcile } from "./ledger.ts";
import {
  checkerPacket,
  currentCycle,
  extractorPacket,
  isBlocking,
  modernizerPacket,
} from "./packet.ts";
import { OUTPUT_SCHEMAS } from "./roles.ts";
import { withhold } from "./settle.ts";
import { squash } from "./text.ts";

/** The reply itself is unusable (schema, packet hash, coverage); a rerun may produce a better one. */
export class OutputRejectedError extends Error {
  override name = "OutputRejectedError";
}

/**
 * Adapts a recorder run for the runner's `accept` hook: a rejected reply is malformed output and
 * shares the retries; any other error is a bug or a state problem and propagates unrecorded.
 */
export function acceptRecording(check: (output: unknown) => void): (output: unknown) => void {
  return (output) => {
    try {
      check(output);
    } catch (error) {
      if (error instanceof OutputRejectedError) throw new MalformedOutputError(error.message);
      throw error;
    }
  };
}

export interface RecordContext {
  glossaries: Glossaries;
  glossaryHash: string;
  roleVersion: string;
  model: string;
  now: string;
  /** Injected in tests to skip loading the KJV name list. */
  isName?: (word: string) => boolean;
}

interface ExtractorOutput {
  packet_hash: string;
  ideas: ExtractedIdea[];
  quote_spans: string[];
}
interface ModernizerOutput {
  packet_hash: string;
  modern_heading: string;
  modern_text: string;
  flag_notes: { type: FlagType; idea: number; note: string }[];
  typo_notes: string;
  cannot_modernize: string;
}
export interface CheckerOutput {
  packet_hash: string;
  judgments: { idea: number; verdict: IdeaVerdict; detail: string }[];
  added: string[];
  disputed_rulings: { idea: number; modality: Modality; strength: string; note: string }[];
  warning_rulings: { check: string; ruling: "accepted" | "rejected"; detail: string }[];
  voice: string;
  dated_view: boolean;
}

export function validated<T>(
  role: keyof typeof OUTPUT_SCHEMAS,
  output: unknown,
  expectedHash: string,
): T {
  const problems = validateJson(output, OUTPUT_SCHEMAS[role]);
  if (problems.length)
    throw new OutputRejectedError(`${role} output is malformed:\n${problems.join("\n")}`);
  const hash = (output as { packet_hash: string }).packet_hash;
  if (hash !== expectedHash) {
    throw new OutputRejectedError(
      `${role} output was made from a different packet (got ${hash.slice(0, 12)}, current is ${expectedHash.slice(0, 12)}); rebuild the packet and rerun`,
    );
  }
  return output as T;
}

export function recordExtraction(s: SectionState, output: unknown, ctx: RecordContext): string {
  const out = validated<ExtractorOutput>("extractor", output, extractorPacket(s).hash);
  if (s.extractions.length >= 2) throw new Error(`${s.id}: both extractions are already recorded`);
  const max = s.original_sentences.length - 1;
  for (const idea of out.ideas) {
    const bad = idea.sentences.filter((i) => i < 0 || i > max);
    if (!idea.sentences.length || bad.length) {
      throw new OutputRejectedError(
        `extractor output is malformed: idea "${idea.text}" cites sentences ${idea.sentences.join(", ") || "none"} (valid 0–${max})`,
      );
    }
  }
  const by = s.extractions.length === 0 ? "extractor_1" : "extractor_2";
  s.extractions.push({
    by,
    packet_hash: out.packet_hash,
    role_version: ctx.roleVersion,
    ideas: out.ideas,
    quote_spans: out.quote_spans,
  });
  s.provenance.role_versions.extractor = ctx.roleVersion;
  if (s.extractions.length < 2) return `${by} recorded; run the second extraction`;
  s.ideas = reconcile(s.extractions);
  const flatOriginal = squash(s.original_text);
  const known = new Set(s.quotes.map((q) => squash(q.span)));
  const ignored: string[] = [];
  for (const span of s.extractions.flatMap((e) => e.quote_spans)) {
    const flat = squash(span);
    if (!flat || known.has(flat)) continue;
    if (!flatOriginal.includes(flat)) {
      ignored.push(span);
      continue;
    }
    known.add(flat);
    s.quotes.push({
      span: flat,
      osis: null,
      source: "extractor",
      kjv_match: "none",
      kjv_text: null,
      bsb_text: null,
      bsb_note: null,
    });
  }
  const disputed = s.ideas.filter((i) => i.disputed).length;
  return `ledger: ${s.ideas.length} ideas, ${disputed} disputed${ignored.length ? `; ignored ${ignored.length} quotation span(s) not found verbatim in the original` : ""}`;
}

export function recordModernization(s: SectionState, output: unknown, ctx: RecordContext): string {
  const packet = modernizerPacket(s, ctx.glossaries);
  const out = validated<ModernizerOutput>("modernizer", output, packet.hash);
  if (out.cannot_modernize.trim()) {
    withhold(s, `modernizer: ${out.cannot_modernize.trim()}`);
    return `withheld: ${s.withheld_reason}`;
  }
  if (!out.modern_text.trim())
    throw new OutputRejectedError("modernizer output is malformed: empty modern_text");
  const notes: RoundNote[] = out.flag_notes.map((n) => ({
    about: n.type,
    ...(n.idea > 0 ? { idea: n.idea } : {}),
    note: n.note,
  }));
  if (out.typo_notes.trim()) notes.push({ about: "typo", note: out.typo_notes.trim() });
  const cycle = currentCycle(s);
  s.rounds.push({
    round: s.rounds.length,
    cycle,
    kind: "draft",
    modern_heading: out.modern_heading.trim() || null,
    modern_text: out.modern_text.trim(),
    modernizer_packet_hash: packet.hash,
    modernizer_version: ctx.roleVersion,
    notes,
    check: null,
  });
  s.code_checks = runCodeChecks(s, out.modern_text, ctx.glossaries, ctx.isName);
  s.provenance.role_versions.modernizer = ctx.roleVersion;
  s.provenance.modernizer_model = ctx.model;
  s.provenance.glossary_hash = ctx.glossaryHash;
  const failing = s.code_checks.filter((c) => c.result === "fail");
  return failing.length
    ? `round ${s.rounds.length - 1}: blocking code checks fail (${failing.map((c) => c.check).join(", ")}); back to the modernizer`
    : `round ${s.rounds.length - 1}: code checks pass; run the checker`;
}

const sameFlag = (
  a: { type: string; idea?: number },
  b: { about?: string; type?: string; idea?: number },
) => a.type === (b.type ?? b.about) && (a.idea ?? 0) === (b.idea ?? 0);

/** Validates a checker's coverage, applies its rulings, and turns its verdicts into flags. */
export function judge(s: SectionState, out: CheckerOutput): Flag[] {
  const ideaNumbers = s.ideas.map((i) => i.n);
  const judged = out.judgments.map((j) => j.idea);
  const missing = ideaNumbers.filter((n) => !judged.includes(n));
  const extra = judged.filter((n, k) => !ideaNumbers.includes(n) || judged.indexOf(n) !== k);
  if (missing.length || extra.length) {
    throw new OutputRejectedError(
      `checker output is malformed: judge every idea once (missing ${missing.join(", ") || "none"}; unknown or repeated ${extra.join(", ") || "none"})`,
    );
  }
  const needRuling = s.ideas.filter((i) => i.disputed && !i.ruling).map((i) => i.n);
  const ruled = out.disputed_rulings.map((r) => r.idea);
  const unruled = needRuling.filter((n) => !ruled.includes(n));
  if (unruled.length) {
    throw new OutputRejectedError(
      `checker output is malformed: rule on disputed idea(s) ${unruled.join(", ")}`,
    );
  }
  const warnings = s.code_checks.filter((c) => c.result === "warn").map((c) => c.check);
  const unanswered = warnings.filter((w) => !out.warning_rulings.some((r) => r.check === w));
  if (unanswered.length) {
    throw new OutputRejectedError(
      `checker output is malformed: rule on warning(s) ${unanswered.join(", ")}`,
    );
  }

  for (const r of out.disputed_rulings) {
    const idea = s.ideas.find((i) => i.n === r.idea);
    if (idea?.disputed) idea.ruling = { modality: r.modality, strength: r.strength, note: r.note };
  }
  for (const c of s.code_checks) {
    const r = out.warning_rulings.find((w) => w.check === c.check);
    if (c.result === "warn" && r) c.checker_ruling = r.ruling;
  }

  const flag = (type: FlagType, detail: string, idea?: number): Flag => ({
    type,
    ...(idea ? { idea } : {}),
    detail,
    origin: "checker",
    status: "open",
  });
  const flags: Flag[] = [
    ...out.judgments
      .filter((j) => j.verdict !== "same")
      .map((j) => flag(j.verdict as Exclude<IdeaVerdict, "same">, j.detail, j.idea)),
    ...out.added.map((a) => flag("added", a)),
    ...out.warning_rulings
      .filter((r) => r.ruling === "rejected" && warnings.includes(r.check))
      .map((r) => flag("warning_rejected", `${r.check}: ${r.detail}`)),
  ];
  if (out.voice.trim()) flags.push(flag("voice", out.voice.trim()));
  if (out.dated_view) {
    flags.push(flag("dated_view", "Henry's view here may read as dated or harsh today."));
    if (!s.tags.includes("dated_view")) s.tags.push("dated_view");
  }
  return flags;
}

export function recordCheck(s: SectionState, output: unknown, ctx: RecordContext): string {
  const packet = checkerPacket(s, ctx.glossaries);
  const out = validated<CheckerOutput>("checker", output, packet.hash);
  const flags = judge(s, out);

  // Earlier flags in this cycle that the checker did not raise again are resolved; a flag the
  // modernizer answered with a note is recorded as withdrawn after that note.
  const cycle = currentCycle(s);
  const rounds = s.rounds.filter((r) => r.cycle === cycle);
  const current = rounds.at(-1);
  if (!current) throw new Error(`${s.id}: no round to check`);
  for (const r of rounds.slice(0, -1)) {
    for (const f of r.check?.flags ?? []) {
      if (f.status !== "open" || !isBlocking(f)) continue;
      if (flags.some((g) => sameFlag(g, f))) continue;
      f.status = current.notes.some((n) => sameFlag(f, n)) ? "withdrawn_after_note" : "closed";
    }
  }

  const blocking = flags.filter(isBlocking);
  current.check = {
    packet_hash: packet.hash,
    role_version: ctx.roleVersion,
    verdict: blocking.length ? "flags" : "pass",
    judgments: out.judgments,
    added: out.added,
    flags,
  };
  s.provenance.role_versions.checker = ctx.roleVersion;
  s.provenance.checker_model = ctx.model;
  return blocking.length
    ? `round ${current.round}: ${blocking.length} blocking flag(s); back to the modernizer`
    : `round ${current.round}: checker passed; run \`just settle\``;
}

/**
 * A fresh checker's sample re-check of an agent_verified section. A pass is recorded and the
 * section stays verified; any blocking flag sends it back into the loop with those flags open.
 */
export function recordRecheck(s: SectionState, output: unknown, ctx: RecordContext): string {
  const packet = checkerPacket(s, ctx.glossaries, true);
  const out = validated<CheckerOutput>("checker", output, packet.hash);
  const flags = judge(s, out);
  const blocking = flags.filter(isBlocking);
  const last = s.rounds.at(-1);
  s.rounds.push({
    round: s.rounds.length,
    cycle: last?.cycle ?? 0,
    kind: "recheck",
    modern_heading: s.modern_heading,
    modern_text: s.modern_text ?? "",
    modernizer_packet_hash: last?.modernizer_packet_hash ?? "",
    modernizer_version: last?.modernizer_version ?? "",
    notes: [],
    check: {
      packet_hash: packet.hash,
      role_version: ctx.roleVersion,
      verdict: blocking.length ? "flags" : "pass",
      judgments: out.judgments,
      added: out.added,
      flags,
    },
  });
  if (!blocking.length) return "re-check passed; still agent_verified";
  s.status = "unprocessed";
  s.modern_heading = null;
  s.modern_text = null;
  s.text_hash = null;
  s.ai_modernized = false;
  return `re-check raised ${blocking.length} blocking flag(s); back to the modernizer`;
}
