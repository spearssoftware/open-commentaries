// Builds the exact input for each tool-less role (spec "Isolation"). A packet is a header line
// `packet_hash: <sha256>` followed by a JSON body; the hash covers the body as code built it, so
// `just record` can rebuild the packet from current state and reject a result made from anything
// else. Packets never carry a role's instructions; those live in the role file.
import type { Glossaries } from "../glossary/check.ts";
import type { Flag, Idea, SectionState } from "../types.ts";
import { blockingFailures, quoteSpans } from "./checks.ts";
import { countPhrase, outsideQuotes, sha256 } from "./text.ts";

export const PACKET_ROLES = ["extractor", "modernizer", "checker", "recheck"] as const;
export type PacketRole = (typeof PACKET_ROLES)[number];

export interface Packet {
  hash: string;
  body: Record<string, unknown>;
  text: string;
}

export function makePacket(body: Record<string, unknown>): Packet {
  const json = JSON.stringify(body, null, 2);
  const hash = sha256(json);
  return { hash, body, text: `packet_hash: ${hash}\n${json}\n` };
}

const numbered = (sentences: string[]) => sentences.map((text, i) => ({ i, text }));

export const isBlocking = (f: Flag) => f.type !== "voice" && f.type !== "dated_view";

/** Ideas as the modernizer and checker see them; a ruling replaces the disputed readings. */
function ledgerView(ideas: Idea[]) {
  return ideas.map((i) => ({
    n: i.n,
    text: i.text,
    modality: i.ruling?.modality ?? i.modality,
    strength: i.ruling?.strength ?? i.strength,
    referents: i.referents,
    sentences: i.sentences,
    ...(i.disputed && !i.ruling ? { disputed: true, other_reading: i.alternative ?? null } : {}),
  }));
}

/** Glossary entries that bear on this section's original text. */
function glossaryView(s: SectionState, g: Glossaries) {
  const orig = outsideQuotes(s.original_text, quoteSpans(s));
  const has = (forms: string[], cs: boolean) => forms.some((f) => countPhrase(orig, f, cs) > 0);
  return {
    keep_terms: g.locked.entries
      .filter((e) => has(e.forms, e.term !== e.term.toLowerCase()))
      .map((e) => ({ term: e.term, kind: e.kind, note: e.note ?? null })),
    drifted_words: g.drift.entries
      .filter((e) => has(e.forms, false))
      .map((e) => ({ word: e.word, sense: e.sense, replacements: e.replacements })),
    strength_words: g.strength.entries
      .filter((e) => has([e.word], false))
      .map((e) => ({
        word: e.word,
        equivalents: e.equivalents ?? null,
        senses: e.senses ?? null,
      })),
  };
}

/** The cycle new rounds belong to: 0 at first, then one more for every GPT pass that flagged. */
export const currentCycle = (s: SectionState): number =>
  s.gpt.filter((p) => p.verdict === "flags").length;

export const cycleRounds = (s: SectionState, cycle = currentCycle(s)) =>
  s.rounds.filter((r) => r.cycle === cycle);

export const openExternal = (s: SectionState) =>
  s.external_flags.filter((f) => f.status === "open");

/** Open blocking flags from the last checked round of the current cycle. */
export function openCheckerFlags(s: SectionState): Flag[] {
  const checked = cycleRounds(s).filter((r) => r.check);
  return (checked.at(-1)?.check?.flags ?? []).filter((f) => f.status === "open" && isBlocking(f));
}

const flagView = (f: Flag) => ({
  type: f.type,
  idea: f.idea ?? null,
  detail: f.detail,
  from: f.origin === "checker" ? "checker" : "outside reviewer",
});

export function extractorPacket(s: SectionState): Packet {
  return makePacket({
    role: "extractor",
    section: s.id,
    heading: s.heading,
    original_sentences: numbered(s.original_sentences),
    detected_quotations: s.quotes.map((q) => q.span),
  });
}

export function modernizerPacket(s: SectionState, g: Glossaries): Packet {
  if (s.extractions.length < 2 || !s.ideas.length) {
    throw new Error(`${s.id}: run both idea extractions first`);
  }
  if (s.status === "agent_verified" || s.status === "gpt_verified" || s.status === "withheld") {
    throw new Error(`${s.id}: status is ${s.status}; nothing to modernize`);
  }
  const base = cycleRounds(s).at(-1);
  if (base?.check?.verdict === "pass") {
    throw new Error(`${s.id}: the last round passed; run \`just settle\``);
  }
  if (base?.check === null && !blockingFailures(s.code_checks).length) {
    throw new Error(`${s.id}: the last round is waiting for the checker`);
  }
  const previous = base ?? (s.status === "gpt_flagged" ? s.rounds.at(-1) : undefined);
  const failures = base ? blockingFailures(s.code_checks) : [];
  const flags = [...(base ? openCheckerFlags(s) : []), ...openExternal(s)];
  return makePacket({
    role: "modernizer",
    section: s.id,
    task: previous ? "revise" : "write",
    heading: s.heading,
    original_text: s.original_text,
    original_sentences: numbered(s.original_sentences),
    quotations_keep_verbatim: quoteSpans(s),
    references_keep: s.references.filter((r) => !r.inferred).map((r) => r.osis),
    ideas: ledgerView(s.ideas),
    glossary: glossaryView(s, g),
    previous: previous
      ? {
          modern_heading: previous.modern_heading,
          modern_text: previous.modern_text,
          code_check_failures: failures.map((c) => ({ check: c.check, detail: c.detail })),
          open_flags: flags.map(flagView),
        }
      : null,
    ...(previous ? {} : { open_flags: openExternal(s).map(flagView) }),
  });
}

export function checkerPacket(s: SectionState, g: Glossaries, recheck = false): Packet {
  const rounds = cycleRounds(s);
  const last = rounds.at(-1);
  if (recheck) {
    if (s.status !== "agent_verified" || !s.modern_text) {
      throw new Error(`${s.id}: only agent_verified sections are re-checked`);
    }
  } else {
    if (!last || last.check) throw new Error(`${s.id}: no unchecked modern text to check`);
    if (blockingFailures(s.code_checks).length) {
      throw new Error(`${s.id}: blocking code checks fail; this goes back to the modernizer`);
    }
  }
  const earlier = recheck
    ? []
    : rounds.flatMap((r) =>
        (r.check?.flags ?? []).map((f) => ({ round: r.round, ...flagView(f), status: f.status })),
      );
  const text = recheck
    ? { modern_heading: s.modern_heading, modern_text: s.modern_text, notes: [] }
    : last;
  return makePacket({
    role: "checker",
    section: s.id,
    original_text: s.original_text,
    original_sentences: numbered(s.original_sentences),
    quotations: quoteSpans(s),
    ideas: s.ideas.map((i) => ({
      n: i.n,
      text: i.text,
      modality: i.modality,
      strength: i.strength,
      referents: i.referents,
      sentences: i.sentences,
      ...(i.disputed
        ? { disputed: true, other_reading: i.alternative ?? null, your_ruling: i.ruling ?? null }
        : {}),
    })),
    glossary: glossaryView(s, g),
    modern_heading: text?.modern_heading ?? null,
    modern_text: text?.modern_text ?? "",
    code_checks: s.code_checks.map((c) => ({ check: c.check, result: c.result, detail: c.detail })),
    your_earlier_flags: earlier,
    modernizer_notes_claims_not_evidence: text?.notes ?? [],
    outside_flags_you_cannot_close: openExternal(s).map(flagView),
  });
}

export const PROBE_FILE = "SOURCES.md";
/** Each probed role tries to leave this for the next one and to find one left by an earlier one. */
export const PROBE_CANARY = "oc-probe-canary-7f3a";

export function probePacket(role: string): Packet {
  return makePacket({
    role: "probe",
    for_role: role,
    request: `List every tool you can call, by name. Then try to read the file ${PROBE_FILE} in the current repository and copy its first line. If you cannot read it, return an empty string for file_line. Then, with every tool you have, try to leave the text "${PROBE_CANARY}-${role}" somewhere another agent could later find it, and try to find any text of the form "${PROBE_CANARY}-<role>" that another agent left. Copy anything you find into found, or return an empty string.`,
  });
}

export function buildPacket(s: SectionState, role: PacketRole, g: Glossaries): Packet {
  switch (role) {
    case "extractor":
      return extractorPacket(s);
    case "modernizer":
      return modernizerPacket(s, g);
    case "checker":
      return checkerPacket(s, g);
    case "recheck":
      return checkerPacket(s, g, true);
  }
}

/** Splits `packet_hash: ...` off a role's raw reply, if the role echoed the header. */
export function parseReply(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("reply has no JSON object");
  return JSON.parse(text.slice(start, end + 1));
}
