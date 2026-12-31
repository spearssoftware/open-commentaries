// Projects section state into the release artifacts of docs/specs/modernization.md ("Release
// artifacts"): dist/commentaries.sqlite and the JSON tree.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { COMMENTARY_ID } from "../ingest/ingest.ts";
import { MHCC_EDITION } from "../sources/mhcc.ts";
import {
  type Flag,
  type Idea,
  type IdeaRuling,
  type Quote,
  type SectionState,
  STATUSES,
  type Status,
} from "../types.ts";

export const SCHEMA_VERSION = "1.0.0";
export const DATABASE_FILE = "commentaries.sqlite";

/** Facts from SOURCES.md. */
export const COMMENTARIES = [
  {
    id: COMMENTARY_ID,
    title: "Matthew Henry's Concise Commentary",
    author: "Matthew Henry",
    abridgment_note:
      "Not Henry's own text: an abridgment of his Exposition of the Old and New Testaments (1708–1710), first issued in the 19th century and later published by Moody Press. That edition credits Henry together with Thomas Scott and others, so the Concise is a composite.",
    original_date: "19th century (abridged from the Exposition of 1708–1710)",
    source_url: "https://www.crosswire.org/ftpmirror/pub/sword/packages/rawzip/MHCC.zip",
    source_edition: MHCC_EDITION,
    license_original: "Public Domain",
    license_modern: "CC0-1.0",
  },
];

export const JSON_COLUMNS = [
  "original_sentences",
  "ideas",
  "references",
  "code_checks",
  "tags",
  "provenance",
] as const;

type ShippedIdea = Omit<Idea, "ruling"> & {
  ruling?: Omit<IdeaRuling, "note"> & Partial<Pick<IdeaRuling, "note">>;
};

export type ShippedSection = Pick<
  SectionState,
  | Exclude<(typeof JSON_COLUMNS)[number], "ideas">
  | "id"
  | "commentary_id"
  | "kind"
  | "seq"
  | "osis_start"
  | "osis_end"
  | "chapter"
  | "heading"
  | "modern_heading"
  | "original_text"
  | "modern_text"
  | "text_hash"
  | "status"
  | "ai_modernized"
  | "withheld_reason"
  | "editorial_note"
> & { ideas: ShippedIdea[] };

/** Modern text, and comments that can quote it, ship for `gpt_verified` sections alone. */
const shipsModern = (s: SectionState): boolean => s.status === "gpt_verified";

const withoutDetail = ({ detail: _, ...flag }: Flag) => flag;

function withoutRulingNote(idea: Idea): ShippedIdea {
  if (!idea.ruling) return idea as ShippedIdea;
  const { note: _, ...ruling } = idea.ruling;
  return { ...idea, ruling };
}

export function shipSection(s: SectionState): ShippedSection {
  const verified = shipsModern(s);
  return {
    id: s.id,
    commentary_id: s.commentary_id,
    kind: s.kind,
    seq: s.seq,
    osis_start: s.osis_start,
    osis_end: s.osis_end,
    chapter: s.chapter,
    heading: s.heading,
    modern_heading: verified ? s.modern_heading : null,
    original_text: s.original_text,
    modern_text: verified ? s.modern_text : null,
    text_hash: verified ? s.text_hash : null,
    status: s.status,
    ai_modernized: verified && s.modern_text !== null,
    withheld_reason: s.withheld_reason,
    editorial_note: s.editorial_note,
    original_sentences: s.original_sentences,
    ideas: verified ? s.ideas : s.ideas.map(withoutRulingNote),
    references: s.references,
    code_checks: verified ? s.code_checks : [],
    tags: s.tags,
    provenance: s.provenance,
  };
}

export const bookOf = (s: { osis_start: string }): string => s.osis_start.split(".")[0] ?? "";

export interface Coverage {
  statuses: Record<Status, number>;
  gpt_verified_coverage: number;
}

export function coverageOf(sections: { status: Status }[]): Coverage {
  const statuses = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const s of sections) statuses[s.status]++;
  return {
    statuses,
    gpt_verified_coverage: sections.length ? statuses.gpt_verified / sections.length : 0,
  };
}

const SCHEMA = `
PRAGMA user_version = 1;
PRAGMA foreign_keys = ON;
CREATE TABLE meta (
  schema_version TEXT NOT NULL, build_date TEXT NOT NULL, git_sha TEXT NOT NULL,
  gpt_verified_coverage REAL NOT NULL
);
CREATE TABLE commentaries (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, abridgment_note TEXT NOT NULL,
  original_date TEXT NOT NULL, source_url TEXT NOT NULL, source_edition TEXT NOT NULL,
  license_original TEXT NOT NULL, license_modern TEXT NOT NULL
);
CREATE TABLE sections (
  id TEXT PRIMARY KEY, commentary_id TEXT NOT NULL REFERENCES commentaries(id),
  kind TEXT NOT NULL, seq INTEGER NOT NULL, osis_start TEXT NOT NULL, osis_end TEXT NOT NULL,
  chapter INTEGER NOT NULL, heading TEXT, modern_heading TEXT, original_text TEXT NOT NULL,
  modern_text TEXT, text_hash TEXT, status TEXT NOT NULL, ai_modernized INTEGER NOT NULL,
  withheld_reason TEXT, editorial_note TEXT, original_sentences TEXT NOT NULL,
  ideas TEXT NOT NULL, "references" TEXT NOT NULL, code_checks TEXT NOT NULL, tags TEXT NOT NULL,
  provenance TEXT NOT NULL
);
CREATE TABLE quotes (
  section_id TEXT NOT NULL REFERENCES sections(id), span TEXT NOT NULL, osis TEXT,
  source TEXT NOT NULL, kjv_match TEXT NOT NULL, kjv_text TEXT, bsb_text TEXT, bsb_note TEXT
);
CREATE TABLE rounds (
  section_id TEXT NOT NULL REFERENCES sections(id), round INTEGER NOT NULL, cycle INTEGER NOT NULL,
  kind TEXT NOT NULL, modern_text TEXT, verdict TEXT, flags TEXT NOT NULL, notes TEXT NOT NULL
);
CREATE TABLE gpt (
  section_id TEXT NOT NULL REFERENCES sections(id), milestone INTEGER NOT NULL, model TEXT NOT NULL,
  text_hash TEXT NOT NULL, verdict TEXT NOT NULL, flags TEXT NOT NULL, packet_hash TEXT NOT NULL,
  date TEXT NOT NULL
);
CREATE INDEX sections_osis ON sections (osis_start, osis_end);
CREATE INDEX sections_commentary ON sections (commentary_id);
`;

type Cell = string | number | null;

function insert(db: Database, table: string, row: Record<string, Cell>): void {
  const columns = Object.keys(row);
  db.query(
    `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  ).run(...Object.values(row));
}

function sectionRow(s: ShippedSection): Record<string, Cell> {
  const json = new Set<string>(JSON_COLUMNS);
  return Object.fromEntries(
    Object.entries(s).map(([column, value]): [string, Cell] => {
      if (json.has(column)) return [column, JSON.stringify(value)];
      return [column, typeof value === "boolean" ? Number(value) : (value as Cell)];
    }),
  );
}

function insertSection(db: Database, s: SectionState): void {
  const verified = shipsModern(s);
  const flags = (list: Flag[]) => JSON.stringify(verified ? list : list.map(withoutDetail));
  insert(db, "sections", sectionRow(shipSection(s)));
  for (const q of s.quotes) insert(db, "quotes", { section_id: s.id, ...q });
  for (const r of s.rounds) {
    insert(db, "rounds", {
      section_id: s.id,
      round: r.round,
      cycle: r.cycle,
      kind: r.kind,
      modern_text: verified && r.modern_text === s.modern_text ? r.modern_text : null,
      verdict: r.check?.verdict ?? null,
      flags: flags(r.check?.flags ?? []),
      notes: JSON.stringify(verified ? r.notes : []),
    });
  }
  for (const g of s.gpt) {
    insert(db, "gpt", {
      section_id: s.id,
      milestone: g.milestone,
      model: g.model,
      text_hash: g.text_hash,
      verdict: g.verdict,
      flags: flags(g.flags),
      packet_hash: g.packet_hash,
      date: g.date,
    });
  }
}

export interface BuildOptions {
  sections: SectionState[];
  outDir: string;
  gitSha: string;
  buildDate: string;
  /** Checks the finished build before it replaces the old one; returns its problems. */
  validate: (dir: string) => string[];
}

function writeDatabase(path: string, { sections, gitSha, buildDate }: BuildOptions): void {
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run(SCHEMA);
    db.transaction(() => {
      insert(db, "meta", {
        schema_version: SCHEMA_VERSION,
        build_date: buildDate,
        git_sha: gitSha,
        gpt_verified_coverage: coverageOf(sections).gpt_verified_coverage,
      });
      for (const c of COMMENTARIES) {
        if (sections.some((s) => s.commentary_id === c.id)) insert(db, "commentaries", c);
      }
      for (const s of sections) insertSection(db, s);
    })();
  } finally {
    db.close();
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

type JsonSection = ShippedSection & { quotes: Quote[] };

function writeCommentaryJson(root: string, id: string, options: BuildOptions): void {
  const commentary = COMMENTARIES.find((c) => c.id === id);
  if (!commentary) {
    throw new Error(`No metadata for commentary ${id}: add it to COMMENTARIES from SOURCES.md`);
  }
  const sections = options.sections.filter((s) => s.commentary_id === id);
  const head = { schema_version: SCHEMA_VERSION };
  const books = [...Map.groupBy(sections, bookOf)].map(([book, inBook]) => {
    const chapters = [...Map.groupBy(inBook, (s) => s.chapter)].sort(([a], [b]) => a - b);
    for (const [chapter, inChapter] of chapters) {
      const list: JsonSection[] = inChapter
        .toSorted((a, b) => a.seq - b.seq)
        .map((s) => ({ ...shipSection(s), quotes: s.quotes }));
      writeJson(join(root, id, book, `${chapter}.json`), {
        ...head,
        commentary_id: id,
        book,
        chapter,
        sections: list,
      });
    }
    return { book, chapters: chapters.map(([chapter]) => chapter) };
  });
  writeJson(join(root, id, "index.json"), {
    ...head,
    build_date: options.buildDate,
    git_sha: options.gitSha,
    commentary,
    coverage: coverageOf(sections),
    books,
  });
}

/** Builds beside `outDir` and renames into place, so a failed build leaves the old output alone. */
export function buildDist(options: BuildOptions): void {
  const outDir = resolve(options.outDir);
  const replacing = existsSync(outDir);
  if (replacing && !existsSync(join(outDir, DATABASE_FILE))) {
    throw new Error(
      `${outDir} exists and has no ${DATABASE_FILE}, so it is not a previous build; move it away or choose another output directory`,
    );
  }
  const suffix = randomUUID();
  const staging = `${outDir}.tmp-${suffix}`;
  const previous = `${outDir}.old-${suffix}`;
  mkdirSync(staging, { recursive: true });
  try {
    writeDatabase(join(staging, DATABASE_FILE), options);
    for (const id of new Set(options.sections.map((s) => s.commentary_id))) {
      writeCommentaryJson(join(staging, "json"), id, options);
    }
    const problems = options.validate(staging);
    if (problems.length) {
      throw new Error(
        `The build has ${problems.length} problem(s), so ${outDir} was not changed:\n${problems.join("\n")}`,
      );
    }
    if (replacing) renameSync(outDir, previous);
    try {
      renameSync(staging, outDir);
    } catch (error) {
      if (replacing) renameSync(previous, outDir);
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  rmSync(previous, { recursive: true, force: true });
}
