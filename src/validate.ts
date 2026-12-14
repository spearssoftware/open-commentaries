// Runtime validation of section state files against src/types.ts. Returns a list of problems
// (empty when valid) so a test can report every issue at once.

import {
  CHECK_RESULTS,
  FLAG_ORIGINS,
  FLAG_STATUSES,
  FLAG_TYPES,
  IDEA_SOURCES,
  IDEA_VERDICTS,
  KJV_MATCHES,
  MODALITIES,
  QUOTE_SOURCES,
  SECTION_KINDS,
  SECTION_TAGS,
  STATUSES,
} from "./types.ts";

type Check = (value: unknown, path: string, problems: string[]) => void;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str: Check = (v, p, out) => {
  if (typeof v !== "string") out.push(`${p}: expected string`);
};
const num: Check = (v, p, out) => {
  if (typeof v !== "number" || !Number.isInteger(v)) out.push(`${p}: expected integer`);
};
const bool: Check = (v, p, out) => {
  if (typeof v !== "boolean") out.push(`${p}: expected boolean`);
};
const nul: Check = (v, p, out) => {
  if (v !== null) out.push(`${p}: expected null`);
};
const oneOf =
  (...values: readonly string[]): Check =>
  (v, p, out) => {
    if (typeof v !== "string" || !values.includes(v))
      out.push(`${p}: expected one of ${values.join("|")}`);
  };
const nullable =
  (check: Check): Check =>
  (v, p, out) => {
    if (v !== null) check(v, p, out);
  };
const optional =
  (check: Check): Check =>
  (v, p, out) => {
    if (v !== undefined) check(v, p, out);
  };
const array =
  (check: Check): Check =>
  (v, p, out) => {
    if (!Array.isArray(v)) out.push(`${p}: expected array`);
    else
      v.forEach((item, i) => {
        check(item, `${p}[${i}]`, out);
      });
  };
const record =
  (check: Check): Check =>
  (v, p, out) => {
    if (!isObject(v)) out.push(`${p}: expected object`);
    else for (const [k, item] of Object.entries(v)) check(item, `${p}.${k}`, out);
  };
const shape =
  (fields: Record<string, Check>): Check =>
  (v, p, out) => {
    if (!isObject(v)) {
      out.push(`${p}: expected object`);
      return;
    }
    for (const [key, check] of Object.entries(fields)) check(v[key], `${p}.${key}`, out);
    for (const key of Object.keys(v))
      if (!(key in fields)) out.push(`${p}.${key}: unexpected field`);
  };

const modality = oneOf(...MODALITIES);

export const flagShape = shape({
  type: oneOf(...FLAG_TYPES),
  idea: optional(num),
  detail: str,
  origin: oneOf(...FLAG_ORIGINS),
  status: oneOf(...FLAG_STATUSES),
  issue: optional(num),
});

const extractedIdeaFields = {
  text: str,
  modality,
  strength: str,
  referents: array(str),
  sentences: array(num),
};

const section = shape({
  id: str,
  commentary_id: str,
  kind: oneOf(...SECTION_KINDS),
  seq: num,
  osis_start: str,
  osis_end: str,
  chapter: num,
  heading: nullable(str),
  original_text: str,
  original_sentences: array(str),
  references: array(shape({ osis: str, inferred: bool })),
  quotes: array(
    shape({
      span: str,
      osis: nullable(str),
      source: oneOf(...QUOTE_SOURCES),
      kjv_match: oneOf(...KJV_MATCHES),
      kjv_text: nullable(str),
      bsb_text: nullable(str),
      bsb_note: nullable(str),
    }),
  ),
  extractions: array(
    shape({
      by: oneOf(...IDEA_SOURCES),
      packet_hash: str,
      role_version: str,
      ideas: array(shape(extractedIdeaFields)),
      quote_spans: array(str),
    }),
  ),
  ideas: array(
    shape({
      ...extractedIdeaFields,
      n: num,
      found_by: array(oneOf(...IDEA_SOURCES)),
      disputed: bool,
      alternative: optional(shape({ text: str, modality, strength: str })),
      ruling: optional(shape({ modality, strength: str, note: str })),
    }),
  ),
  modern_heading: nullable(str),
  modern_text: nullable(str),
  text_hash: nullable(str),
  code_checks: array(
    shape({
      check: str,
      result: oneOf(...CHECK_RESULTS),
      detail: str,
      checker_ruling: optional(oneOf("accepted", "rejected")),
    }),
  ),
  rounds: array(
    shape({
      round: num,
      cycle: num,
      kind: oneOf("draft", "recheck"),
      modern_heading: nullable(str),
      modern_text: str,
      modernizer_packet_hash: str,
      modernizer_version: str,
      notes: array(shape({ about: oneOf(...FLAG_TYPES, "typo"), idea: optional(num), note: str })),
      check: nullable(
        shape({
          packet_hash: str,
          role_version: str,
          verdict: oneOf("pass", "flags"),
          judgments: array(shape({ idea: num, verdict: oneOf(...IDEA_VERDICTS), detail: str })),
          added: array(str),
          flags: array(flagShape),
        }),
      ),
    }),
  ),
  external_flags: array(flagShape),
  gpt: array(
    shape({
      milestone: num,
      text_hash: str,
      model: str,
      verdict: oneOf("pass", "flags"),
      flags: array(flagShape),
      packet_hash: str,
      date: str,
    }),
  ),
  status: oneOf(...STATUSES),
  withheld_reason: nullable(str),
  ai_modernized: bool,
  tags: array(oneOf(...SECTION_TAGS)),
  editorial_note: nul,
  provenance: shape({
    role_versions: record(str),
    prompt_versions: record(str),
    glossary_hash: nullable(str),
    modernizer_model: nullable(str),
    checker_model: nullable(str),
    gpt_model: nullable(str),
    source_edition: str,
    generated_at: nullable(str),
  }),
});

export function validateSection(value: unknown, path = "section"): string[] {
  const problems: string[] = [];
  section(value, path, problems);
  if (problems.length === 0 && isObject(value)) {
    if (value.ai_modernized !== (value.modern_text !== null)) {
      problems.push(`${path}: ai_modernized must be true exactly when modern_text is non-null`);
    }
  }
  return problems;
}
