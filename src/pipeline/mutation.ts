// The mutation test (spec "Mutation test"): the mutator plants one known error in a verified
// section; a checker that does not know which items are mutated must flag it. Unmutated verified
// sections are mixed in to measure false positives.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Glossaries } from "../glossary/check.ts";
import type { Flag, FlagType, SectionState } from "../types.ts";
import { blockingFailures, runCodeChecks } from "./checks.ts";
import { checkerPacket, isBlocking, makePacket, type Packet } from "./packet.ts";
import { type CheckerOutput, judge, validated } from "./record.ts";
import { ROOT } from "./roles.ts";
import { sha256 } from "./text.ts";

export const MUTATION_TYPES = [
  "dropped_idea",
  "added_explanation",
  "weakened_strength",
  "strengthened_strength",
  "question_to_statement",
  "removed_conditional",
  "exhortation_to_assertion",
  "pronoun_to_name",
  "narrowed_group",
  "flipped_negation_scope",
  "softened_theology",
] as const;
export type MutationType = (typeof MUTATION_TYPES)[number];

/** Flag types that count as catching each mutation type. */
export const CATCHES: Record<MutationType, FlagType[]> = {
  dropped_idea: ["missing"],
  added_explanation: ["added"],
  weakened_strength: ["weakened", "changed"],
  strengthened_strength: ["strengthened", "changed"],
  question_to_statement: ["form_changed", "changed"],
  removed_conditional: ["form_changed", "changed"],
  exhortation_to_assertion: ["form_changed", "changed"],
  pronoun_to_name: ["referent_changed", "changed"],
  narrowed_group: ["referent_changed", "changed"],
  flipped_negation_scope: ["changed"],
  softened_theology: ["changed", "weakened"],
};

export const MUTATION_SETS = ["tuning", "heldout"] as const;
export type MutationSet = (typeof MUTATION_SETS)[number];
/**
 * John chapters each set's mutated items are drawn from. Tuning reaches into John 4–9 for types
 * that John 1–3 has too few places for; a section with an item in one set is refused by the other,
 * so the held-out set stays independent of what tuning saw.
 */
export const SET_CHAPTERS: Record<MutationSet, [number, number]> = {
  tuning: [1, 9],
  heldout: [4, 21],
};
/** John chapters each set's controls (unmutated verified sections) are drawn from. */
export const CONTROL_CHAPTERS: Record<MutationSet, [number, number]> = {
  tuning: [1, 3],
  heldout: [4, 21],
};
const otherSet = (set: MutationSet): MutationSet => (set === "tuning" ? "heldout" : "tuning");
/** Sections with an item in the given set. */
export const sectionsIn = (set: MutationSet, root = ROOT): Set<string> =>
  new Set(readItems(set, root).map((i) => i.section));
export const MIN_PER_TYPE = 10;
export const VERIFIERS = ["claude", "claude-runner", "gpt"] as const;
export type Verifier = (typeof VERIFIERS)[number];

export interface MutationItem {
  item: string;
  set: MutationSet;
  section: string;
  type: MutationType;
  /** The mutated ledger idea; 0 for added explanations. */
  idea: number;
  description: string;
  mutated_text: string;
  source_text_hash: string;
  packet_hash: string;
  mutator_version: string;
}

export interface MutationResult {
  item: string;
  verifier: Verifier;
  /** Null for a control (an unmutated section). */
  type: MutationType | null;
  packet_hash: string;
  role_version: string;
  flags: Pick<Flag, "type" | "idea" | "detail">[];
}

const setDir = (set: MutationSet, root = ROOT) => join(root, "mutations", set);
const resultDir = (set: MutationSet, verifier: Verifier, root = ROOT) =>
  join(root, "mutation-results", set, verifier);

const verified = (s: SectionState) => s.status === "agent_verified" || s.status === "gpt_verified";

export function mutatorPacket(s: SectionState, type: MutationType): Packet {
  if (!verified(s) || !s.modern_text)
    throw new Error(`${s.id}: only verified sections are mutated`);
  return makePacket({
    role: "mutator",
    section: s.id,
    mutation_type: type,
    original_text: s.original_text,
    ideas: s.ideas.map((i) => ({
      n: i.n,
      text: i.text,
      modality: i.ruling?.modality ?? i.modality,
      strength: i.ruling?.strength ?? i.strength,
      referents: i.referents,
    })),
    modern_text: s.modern_text,
  });
}

interface MutatorOutput {
  packet_hash: string;
  mutated_text: string;
  idea: number;
  description: string;
}

/** Validates a mutator reply and builds the item. Code checks must not catch it on their own. */
export function makeItem(
  s: SectionState,
  set: MutationSet,
  type: MutationType,
  output: unknown,
  g: Glossaries,
  mutatorVersion: string,
  isName?: (w: string) => boolean,
  root = ROOT,
): MutationItem {
  const [lo, hi] = SET_CHAPTERS[set];
  if (s.chapter < lo || s.chapter > hi) {
    throw new Error(`${s.id}: the ${set} set is drawn from John ${lo}–${hi}`);
  }
  if (sectionsIn(otherSet(set), root).has(s.id)) {
    throw new Error(`${s.id}: already used by the ${otherSet(set)} set; pick another section`);
  }
  const packet = mutatorPacket(s, type);
  const out = validated<MutatorOutput>("mutator", output, packet.hash);
  const text = out.mutated_text.trim();
  if (!text)
    throw new Error(`${s.id}: the mutator found no place for ${type}; pick another section`);
  if (text === s.modern_text) throw new Error(`${s.id}: the mutated text is unchanged`);
  if (type !== "added_explanation" && !s.ideas.some((i) => i.n === out.idea)) {
    throw new Error(`mutator output is malformed: idea ${out.idea} is not in the ledger`);
  }
  const caught = blockingFailures(runCodeChecks(s, text, g, isName));
  if (caught.length) {
    throw new Error(
      `${s.id}: code checks already catch this mutation (${caught.map((c) => c.check).join(", ")}); rerun the mutator`,
    );
  }
  const short = s.id.split(":")[1] ?? s.id;
  return {
    item: `${type}--${short}`,
    set,
    section: s.id,
    type,
    idea: type === "added_explanation" ? 0 : out.idea,
    description: out.description,
    mutated_text: text,
    source_text_hash: s.text_hash ?? sha256(s.modern_text ?? ""),
    packet_hash: packet.hash,
    mutator_version: mutatorVersion,
  };
}

export function saveItem(item: MutationItem, root = ROOT): string {
  const dir = setDir(item.set, root);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${item.item}.json`);
  if (existsSync(path))
    throw new Error(`${item.item} already exists in ${item.set}; sets are append-only`);
  writeFileSync(path, `${JSON.stringify(item, null, 2)}\n`);
  return path;
}

export function readItems(set: MutationSet, root = ROOT): MutationItem[] {
  const dir = setDir(set, root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as MutationItem);
}

/** The section as a checker sees it for a test item: the mutated text, or the verified text. */
export function itemSection(s: SectionState, text: string, g: Glossaries): SectionState {
  const copy = structuredClone(s);
  copy.status = "agent_verified";
  copy.modern_text = text;
  copy.text_hash = sha256(text);
  copy.ai_modernized = true;
  copy.external_flags = [];
  copy.code_checks = runCodeChecks(copy, text, g);
  return copy;
}

export const controlId = (s: SectionState) => `control--${s.id.split(":")[1] ?? s.id}`;

/**
 * Every item to score: the set's mutations plus controls, which are the unmutated verified texts
 * of the set's control chapters that hold one of its items, leaving out sections the other set
 * uses. Sorted by a hash so controls are mixed in.
 */
export function testItems(
  set: MutationSet,
  sections: SectionState[],
  root = ROOT,
): {
  item: string;
  section: SectionState;
  text: string;
  type: MutationType | null;
  idea: number;
}[] {
  const items = readItems(set, root);
  const byId = new Map(sections.map((s) => [s.id, s]));
  const out: {
    item: string;
    section: SectionState;
    text: string;
    type: MutationType | null;
    idea: number;
  }[] = items.map((i) => {
    const section = byId.get(i.section);
    if (!section) throw new Error(`${i.item}: section ${i.section} not found`);
    return { item: i.item, section, text: i.mutated_text, type: i.type, idea: i.idea };
  });
  const chapters = new Set(out.map((o) => o.section.chapter));
  const [lo, hi] = CONTROL_CHAPTERS[set];
  const usedElsewhere = sectionsIn(otherSet(set), root);
  for (const s of sections) {
    if (
      verified(s) &&
      s.modern_text &&
      chapters.has(s.chapter) &&
      s.chapter >= lo &&
      s.chapter <= hi &&
      !usedElsewhere.has(s.id)
    ) {
      out.push({ item: controlId(s), section: s, text: s.modern_text, type: null, idea: 0 });
    }
  }
  return out.sort((a, b) => sha256(a.item).localeCompare(sha256(b.item)));
}

export function itemPacket(section: SectionState, text: string, g: Glossaries): Packet {
  return checkerPacket(itemSection(section, text, g), g, true);
}

export function claudeResult(
  item: string,
  type: MutationType | null,
  section: SectionState,
  text: string,
  output: unknown,
  g: Glossaries,
  roleVersion: string,
  verifier: Verifier = "claude",
): MutationResult {
  const s = itemSection(section, text, g);
  const packet = checkerPacket(s, g, true);
  const out = validated<CheckerOutput>("checker", output, packet.hash);
  const flags = judge(s, out).filter(isBlocking);
  return {
    item,
    verifier,
    type,
    packet_hash: packet.hash,
    role_version: roleVersion,
    flags: flags.map((f) => ({
      type: f.type,
      ...(f.idea ? { idea: f.idea } : {}),
      detail: f.detail,
    })),
  };
}

export function saveResult(set: MutationSet, r: MutationResult, root = ROOT): void {
  const dir = resultDir(set, r.verifier, root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${r.item}.json`), `${JSON.stringify(r, null, 2)}\n`);
}

export function readResults(set: MutationSet, verifier: Verifier, root = ROOT): MutationResult[] {
  const dir = resultDir(set, verifier, root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as MutationResult);
}

export interface Score {
  items: number;
  scored: number;
  caught: number;
  perType: Record<string, { items: number; caught: number }>;
  controls: number;
  falsePositives: number;
  missing: string[];
}

export function isCatch(item: { type: MutationType; idea: number }, r: MutationResult): boolean {
  return r.flags.some(
    (f) =>
      CATCHES[item.type].includes(f.type) &&
      (item.type === "added_explanation" || f.idea === item.idea),
  );
}

export function score(
  items: { item: string; type: MutationType | null; idea: number }[],
  results: MutationResult[],
): Score {
  const byItem = new Map(results.map((r) => [r.item, r]));
  const s: Score = {
    items: 0,
    scored: 0,
    caught: 0,
    perType: {},
    controls: 0,
    falsePositives: 0,
    missing: [],
  };
  for (const i of items) {
    const r = byItem.get(i.item);
    if (!r) {
      s.missing.push(i.item);
      continue;
    }
    if (i.type === null) {
      s.controls++;
      if (r.flags.length) s.falsePositives++;
      continue;
    }
    s.items++;
    s.scored++;
    const t = s.perType[i.type] ?? { items: 0, caught: 0 };
    s.perType[i.type] = t;
    t.items++;
    if (isCatch({ type: i.type, idea: i.idea }, r)) {
      s.caught++;
      t.caught++;
    }
  }
  return s;
}
