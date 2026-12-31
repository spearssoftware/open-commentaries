// Checks a built dist/ against the section state files. Returns a list of problems (empty when
// valid). The expected schema is spelled out here rather than taken from the builder.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../pipeline/text.ts";
import type { SectionState } from "../types.ts";
import { bookOf, coverageOf, DATABASE_FILE, JSON_COLUMNS, SCHEMA_VERSION } from "./build.ts";

const TABLES: Record<string, string> = {
  meta: "schema_version build_date git_sha gpt_verified_coverage",
  commentaries:
    "id title author abridgment_note original_date source_url source_edition license_original license_modern",
  sections:
    "id commentary_id kind seq osis_start osis_end chapter heading modern_heading original_text modern_text text_hash status ai_modernized withheld_reason editorial_note original_sentences ideas references code_checks tags provenance",
  quotes: "section_id span osis source kjv_match kjv_text bsb_text bsb_note",
  rounds: "section_id round cycle kind modern_text verdict flags notes",
  gpt: "section_id milestone model text_hash verdict flags packet_hash date",
};

const INDEXED = ["osis_start,osis_end", "commentary_id"];

type Row = Record<string, unknown>;

const all = (db: Database, sql: string): Row[] => db.query(sql).all() as Row[];

function schemaProblems(db: Database): string[] {
  const out: string[] = [];
  const version = all(db, "PRAGMA user_version")[0]?.user_version;
  if (version !== 1) out.push(`user_version is ${version}, expected 1`);
  const tables = all(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(
    (r) => String(r.name),
  );
  const expected = Object.keys(TABLES).sort();
  if (tables.join() !== expected.join()) {
    out.push(`tables are ${tables.join(", ")}, expected ${expected.join(", ")}`);
  }
  for (const [table, columns] of Object.entries(TABLES)) {
    const found = all(db, `PRAGMA table_info(${table})`).map((r) => String(r.name));
    if (found.join(" ") !== columns) out.push(`${table}: columns are ${found.join(" ")}`);
  }
  const indexes = all(db, "PRAGMA index_list(sections)").map((index) =>
    all(db, `PRAGMA index_info('${index.name}')`)
      .map((c) => c.name)
      .join(),
  );
  for (const columns of INDEXED) {
    if (!indexes.includes(columns)) out.push(`sections: no index on (${columns})`);
  }
  return out;
}

function countProblems(db: Database, sections: SectionState[]): string[] {
  const sum = (of: (s: SectionState) => unknown[]) =>
    sections.reduce((n, s) => n + of(s).length, 0);
  const expected: Record<string, number> = {
    meta: 1,
    commentaries: new Set(sections.map((s) => s.commentary_id)).size,
    sections: sections.length,
    quotes: sum((s) => s.quotes),
    rounds: sum((s) => s.rounds),
    gpt: sum((s) => s.gpt),
  };
  return Object.entries(expected).flatMap(([table, n]) => {
    const found = all(db, `SELECT COUNT(*) AS n FROM ${table}`)[0]?.n;
    return found === n ? [] : [`${table}: ${found} rows, expected ${n}`];
  });
}

/** Whether an audit row of an unverified section carries draft text or a comment that may quote it. */
function leaks(row: Row): boolean {
  const flags = JSON.parse(String(row.flags)) as object[];
  return (
    (row.modern_text ?? null) !== null ||
    (row.notes ?? "[]") !== "[]" ||
    flags.some((f) => "detail" in f)
  );
}

function sectionProblems(
  row: Row,
  s: SectionState,
  audit: { rounds: Row[]; gpt: Row[] },
): string[] {
  const out: string[] = [];
  const bad = (what: string) => out.push(`${s.id}: ${what}`);
  if (row.original_text !== s.original_text) bad("original_text differs from the state file");
  if (row.status !== s.status) bad(`status is ${row.status}, state says ${s.status}`);
  if (s.status !== "gpt_verified") {
    for (const column of ["modern_text", "modern_heading", "text_hash"]) {
      if (row[column] !== null) bad(`${column} must be null on a ${s.status} section`);
    }
    if (row.ai_modernized !== 0) bad(`ai_modernized must be 0 on a ${s.status} section`);
    if (audit.rounds.some(leaks)) bad("rounds leak unverified modern text");
    if (audit.gpt.some(leaks)) bad("gpt rows leak unverified modern text");
    if (row.code_checks !== "[]") bad(`code_checks must be empty on a ${s.status} section`);
    const ideas = JSON.parse(String(row.ideas)) as { ruling?: object }[];
    if (ideas.some((i) => i.ruling && "note" in i.ruling)) bad("ideas leak a checker's note");
    return out;
  }
  if (typeof row.modern_text !== "string") bad("gpt_verified without modern_text");
  else if (sha256(row.modern_text) !== row.text_hash) bad("modern_text does not match text_hash");
  if (row.text_hash !== s.text_hash) bad("text_hash differs from the state file");
  if (row.ai_modernized !== 1) bad("ai_modernized must be 1 on a gpt_verified section");
  if (audit.rounds.some((r) => r.modern_text !== null && r.modern_text !== s.modern_text)) {
    bad("rounds ship a draft that was replaced");
  }
  return out;
}

/** A section row as the JSON tree should hold it. */
function asJson(row: Row, quotes: Row[]): Row {
  const parsed = Object.fromEntries(JSON_COLUMNS.map((c) => [c, JSON.parse(String(row[c]))]));
  return {
    ...row,
    ...parsed,
    ai_modernized: row.ai_modernized === 1,
    quotes: quotes.map(({ section_id: _, ...quote }) => quote),
  };
}

function readJson(path: string, problems: string[]): Row | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Row;
  } catch (error) {
    problems.push(`${path}: unreadable (${error instanceof Error ? error.message : error})`);
    return null;
  }
}

function chapterProblems(
  root: string,
  rows: Row[],
  quotes: Map<unknown, Row[]>,
): { files: string[]; problems: string[] } {
  const problems: string[] = [];
  const byFile = Map.groupBy(rows, (r) =>
    join(String(r.commentary_id), bookOf(r as { osis_start: string }), `${r.chapter}.json`),
  );
  for (const [file, inFile] of byFile) {
    const json = readJson(join(root, file), problems);
    if (!json) continue;
    const first = inFile[0] as Row & { osis_start: string };
    const { sections, ...head } = json;
    const expected = {
      schema_version: SCHEMA_VERSION,
      commentary_id: first.commentary_id,
      book: bookOf(first),
      chapter: first.chapter,
    };
    if (!Bun.deepEquals(head, expected, true)) problems.push(`${file}: wrong header`);
    const found = new Map(
      (Array.isArray(sections) ? (sections as Row[]) : []).map((s) => [s.id, s]),
    );
    if (found.size !== inFile.length) {
      problems.push(`${file}: ${found.size} sections, SQLite has ${inFile.length}`);
    }
    for (const row of inFile) {
      if (!Bun.deepEquals(found.get(row.id), asJson(row, quotes.get(row.id) ?? []), true)) {
        problems.push(`${row.id}: ${file} differs from SQLite`);
      }
    }
  }
  return { files: [...byFile.keys()], problems };
}

function indexProblems(
  root: string,
  id: string,
  sections: SectionState[],
  meta: Row,
  commentary: Row | undefined,
): string[] {
  const problems: string[] = [];
  const file = join(id, "index.json");
  const index = readJson(join(root, file), problems);
  if (!index) return problems;
  const books = [...Map.groupBy(sections, bookOf)].map(([book, inBook]) => ({
    book,
    chapters: [...new Set(inBook.map((s) => s.chapter))].sort((a, b) => a - b),
  }));
  const expected = {
    schema_version: meta.schema_version,
    build_date: meta.build_date,
    git_sha: meta.git_sha,
    commentary,
    coverage: coverageOf(sections),
    books,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (!Bun.deepEquals(index[key], value, true)) problems.push(`${file}: wrong ${key}`);
  }
  return problems;
}

function contentProblems(db: Database, root: string, sections: SectionState[]): string[] {
  const problems = countProblems(db, sections);
  if (all(db, "PRAGMA foreign_key_check").length) problems.push("foreign_key_check is not clean");
  const meta = all(db, "SELECT * FROM meta")[0] ?? {};
  if (meta.schema_version !== SCHEMA_VERSION) problems.push("meta: wrong schema_version");
  if (meta.gpt_verified_coverage !== coverageOf(sections).gpt_verified_coverage) {
    problems.push("meta: wrong gpt_verified_coverage");
  }

  const rows = all(db, "SELECT * FROM sections ORDER BY commentary_id, seq");
  const byId = new Map(rows.map((r) => [r.id, r]));
  const quotes = Map.groupBy(all(db, "SELECT * FROM quotes ORDER BY rowid"), (q) => q.section_id);
  const rounds = Map.groupBy(all(db, "SELECT * FROM rounds"), (r) => r.section_id);
  const gpt = Map.groupBy(all(db, "SELECT * FROM gpt"), (g) => g.section_id);
  for (const s of sections) {
    const row = byId.get(s.id);
    if (!row) problems.push(`${s.id}: missing from sections`);
    else {
      const audit = { rounds: rounds.get(s.id) ?? [], gpt: gpt.get(s.id) ?? [] };
      problems.push(...sectionProblems(row, s, audit));
    }
  }

  const tree = chapterProblems(root, rows, quotes);
  problems.push(...tree.problems);
  const commentaries = new Map(all(db, "SELECT * FROM commentaries").map((c) => [c.id, c]));
  const indexes: string[] = [];
  for (const [id, inCommentary] of Map.groupBy(sections, (s) => s.commentary_id)) {
    indexes.push(join(id, "index.json"));
    problems.push(...indexProblems(root, id, inCommentary, meta, commentaries.get(id)));
  }
  const expected = new Set([...tree.files, ...indexes]);
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (file.endsWith(".json") && !expected.has(file)) problems.push(`${file}: unexpected file`);
  }
  return problems;
}

export function validateDist(outDir: string, sections: SectionState[]): string[] {
  const path = join(outDir, DATABASE_FILE);
  const root = join(outDir, "json");
  const missing = [path, root].filter((p) => !existsSync(p));
  if (missing.length) return missing.map((p) => `${p}: missing`);
  const db = new Database(path, { readonly: true });
  try {
    const schema = schemaProblems(db);
    // The content queries assume these tables and columns.
    return schema.length ? schema : contentProblems(db, root, sections);
  } finally {
    db.close();
  }
}
