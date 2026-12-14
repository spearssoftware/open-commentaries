// Section state schema, as defined in docs/specs/modernization.md ("Section state file").

export const SECTION_KINDS = ["intro", "comment"] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

export const STATUSES = [
  "unprocessed",
  "agent_verified",
  "gpt_verified",
  "gpt_flagged",
  "withheld",
] as const;
export type Status = (typeof STATUSES)[number];

export const SECTION_TAGS = ["dated_view", "pipeline_error", "reader_reported"] as const;
export type SectionTag = (typeof SECTION_TAGS)[number];

export interface Reference {
  osis: string;
  inferred: boolean;
}

export const KJV_MATCHES = ["exact", "loose", "none"] as const;
export type KjvMatch = (typeof KJV_MATCHES)[number];

export const QUOTE_SOURCES = ["extractor", "gpt", "code"] as const;
export type QuoteSource = (typeof QUOTE_SOURCES)[number];

export interface Quote {
  span: string;
  osis: string | null;
  source: QuoteSource;
  kjv_match: KjvMatch;
  kjv_text: string | null;
  bsb_text: string | null;
  bsb_note: string | null;
}

export const MODALITIES = [
  "assertion",
  "exhortation",
  "warning",
  "promise",
  "question",
  "prayer",
  "conditional",
] as const;
export type Modality = (typeof MODALITIES)[number];

export const IDEA_SOURCES = ["extractor_1", "extractor_2", "gpt"] as const;
export type IdeaSource = (typeof IDEA_SOURCES)[number];

/** One idea as an extractor returns it, before reconciliation. */
export interface ExtractedIdea {
  text: string;
  modality: Modality;
  strength: string;
  referents: string[];
  sentences: number[];
}

/** One extractor's raw result, kept for audit and reconciliation. */
export interface Extraction {
  by: IdeaSource;
  packet_hash: string;
  role_version: string;
  ideas: ExtractedIdea[];
  quote_spans: string[];
}

/** The checker's ruling on an idea whose modality or strength the extractions disagree on. */
export interface IdeaRuling {
  modality: Modality;
  strength: string;
  note: string;
}

export interface Idea extends ExtractedIdea {
  n: number;
  found_by: IdeaSource[];
  disputed: boolean;
  /** For a disputed idea: the other extractor's reading. */
  alternative?: Pick<ExtractedIdea, "text" | "modality" | "strength">;
  ruling?: IdeaRuling;
}

export const IDEA_VERDICTS = [
  "same",
  "missing",
  "changed",
  "weakened",
  "strengthened",
  "form_changed",
  "referent_changed",
] as const;
export type IdeaVerdict = (typeof IDEA_VERDICTS)[number];

export interface IdeaJudgment {
  idea: number;
  verdict: IdeaVerdict;
  detail: string;
}

export const CHECK_RESULTS = ["pass", "fail", "warn"] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

export interface CodeCheck {
  check: string;
  result: CheckResult;
  detail: string;
  /** The checker's ruling on a warning: accepted means the warning does not show a problem. */
  checker_ruling?: "accepted" | "rejected";
}

/** Every flag type blocks except `voice` and `dated_view`. */
export const FLAG_TYPES = [
  "missing",
  "changed",
  "weakened",
  "strengthened",
  "form_changed",
  "referent_changed",
  "added",
  "warning_rejected",
  "meaning",
  "wording",
  "voice",
  "dated_view",
] as const;
export type FlagType = (typeof FLAG_TYPES)[number];
export const NON_BLOCKING_FLAGS: readonly FlagType[] = ["voice", "dated_view"];

export const FLAG_ORIGINS = ["checker", "gpt", "reader"] as const;
export type FlagOrigin = (typeof FLAG_ORIGINS)[number];

export const FLAG_STATUSES = ["open", "withdrawn_after_note", "closed"] as const;
export type FlagStatus = (typeof FLAG_STATUSES)[number];

export interface Flag {
  type: FlagType;
  idea?: number;
  detail: string;
  origin: FlagOrigin;
  status: FlagStatus;
  /** GitHub issue number, for reader flags. */
  issue?: number;
}

export interface RoundCheck {
  packet_hash: string;
  role_version: string;
  verdict: "pass" | "flags";
  judgments: IdeaJudgment[];
  added: string[];
  flags: Flag[];
}

/** A modernizer's short note: an answer to one flag, or a source-typo correction. */
export interface RoundNote {
  about: FlagType | "typo";
  idea?: number;
  note: string;
}
export interface Round {
  round: number;
  /** 0 for the first pass; each return from a GPT flag starts the next cycle. */
  cycle: number;
  /** `recheck` rounds are a fresh checker's sample re-check of settled text (spec step 9). */
  kind: "draft" | "recheck";
  modern_heading: string | null;
  modern_text: string;
  modernizer_packet_hash: string;
  modernizer_version: string;
  /** The modernizer's short notes answering flags or recording typo corrections. */
  notes: RoundNote[];
  /** Null until the checker has run on this text (a blocking code check skips it). */
  check: RoundCheck | null;
}

export interface GptPass {
  milestone: number;
  text_hash: string;
  model: string;
  verdict: "pass" | "flags";
  flags: Flag[];
  packet_hash: string;
  date: string;
}

export interface Provenance {
  role_versions: Record<string, string>;
  prompt_versions: Record<string, string>;
  /** SHA-256 of the glossary files the run used; null before modernization. */
  glossary_hash: string | null;
  modernizer_model: string | null;
  checker_model: string | null;
  gpt_model: string | null;
  source_edition: string;
  generated_at: string | null;
}

export interface SectionState {
  id: string;
  commentary_id: string;
  kind: SectionKind;
  seq: number;
  osis_start: string;
  osis_end: string;
  chapter: number;
  heading: string | null;
  original_text: string;
  original_sentences: string[];
  references: Reference[];
  quotes: Quote[];
  extractions: Extraction[];
  ideas: Idea[];
  modern_heading: string | null;
  modern_text: string | null;
  text_hash: string | null;
  code_checks: CodeCheck[];
  rounds: Round[];
  /** Flags from GPT and readers. Only a GPT pass on changed text closes them. */
  external_flags: Flag[];
  gpt: GptPass[];
  status: Status;
  /** Why a section is withheld; null otherwise. */
  withheld_reason: string | null;
  ai_modernized: boolean;
  tags: SectionTag[];
  editorial_note: null;
  provenance: Provenance;
}
