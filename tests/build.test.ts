import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_DIR } from "../src/ingest/ingest.ts";
import { bookSections } from "../src/pipeline/store.ts";
import { sha256 } from "../src/pipeline/text.ts";
import { buildDist, DATABASE_FILE } from "../src/release/build.ts";
import { validateDist } from "../src/release/validate.ts";
import { type Flag, type SectionState, STATUSES } from "../src/types.ts";

const TIMEOUT = 30_000;
const root = mkdtempSync(join(tmpdir(), "oc-build-test-"));
const dist = join(root, "dist");
const sections = readdirSync(DATA_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .flatMap((e) => bookSections(e.name))
  .map((l) => l.state);
const stamp = { gitSha: "0".repeat(40), buildDate: "2026-01-01", validate: () => [] };

beforeAll(() => buildDist({ sections, outDir: dist, ...stamp }), TIMEOUT);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every SQLite cell and every JSON file of a build, as strings. */
function contents(dir: string): string[] {
  const db = new Database(join(dir, DATABASE_FILE), { readonly: true });
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  const cells = tables.flatMap(({ name }) =>
    db
      .query(`SELECT * FROM ${name}`)
      .values()
      .flat()
      .filter((v) => typeof v === "string"),
  );
  db.close();
  const json = readdirSync(join(dir, "json"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".json"))
    .map((f) => readFileSync(join(dir, "json", f), "utf8"));
  return [...cells, ...json];
}

function leaked(haystack: string[], text: string): boolean {
  const escaped = JSON.stringify(text).slice(1, -1);
  return haystack.some((s) => s.includes(text) || s.includes(escaped));
}

function verified(): SectionState {
  const s = sections.find((s) => s.status === "gpt_verified" && s.rounds.length > 0);
  if (!s) throw new Error("data/ has no gpt_verified section to test with");
  return s;
}

describe("buildDist", () => {
  test(
    "the real data builds a valid dist",
    () => {
      expect(validateDist(dist, sections)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "no unverified draft in data/ appears anywhere in the build",
    () => {
      const haystack = contents(dist);
      expect(leaked(haystack, verified().modern_text ?? "")).toBe(true);
      const leaks = sections
        .filter((s) => s.status !== "gpt_verified")
        .filter((s) =>
          [s.modern_text, ...s.rounds.map((r) => r.modern_text)].some(
            (text) => text && leaked(haystack, text),
          ),
        )
        .map((s) => s.id);
      expect(leaks).toEqual([]);
    },
    TIMEOUT,
  );

  test.each(STATUSES.filter((s) => s !== "gpt_verified"))(
    "a %s section ships its original and no modern text",
    (status) => {
      const s = structuredClone(verified());
      s.status = status;
      s.modern_heading = "Unshipped heading sentinel";
      s.modern_text = "Unshipped text sentinel";
      s.text_hash = sha256(s.modern_text);
      const flag: Flag = {
        type: "changed",
        detail: "Unshipped flag sentinel",
        origin: "checker",
        status: "closed",
      };
      for (const r of s.rounds) {
        r.modern_text = "Unshipped round sentinel";
        r.notes = [{ about: "changed", note: "Unshipped note sentinel" }];
        r.check?.flags.push(flag);
      }
      for (const g of s.gpt) g.flags.push(flag);
      expect(s.gpt.length).toBeGreaterThan(0);
      s.code_checks = [{ check: "x", result: "warn", detail: "Unshipped check sentinel" }];
      const idea = s.ideas[0];
      if (!idea) throw new Error("the test section has no ideas");
      idea.ruling = { modality: "assertion", strength: "none", note: "Unshipped ruling sentinel" };
      const out = join(root, `status-${status}`);
      buildDist({ sections: [s], outDir: out, ...stamp });
      expect(validateDist(out, [s])).toEqual([]);
      const haystack = contents(out);
      for (const text of [
        s.modern_heading,
        s.modern_text,
        "Unshipped round sentinel",
        s.text_hash,
      ]) {
        expect(haystack.some((cell) => cell === text)).toBe(false);
      }
      expect(leaked(haystack, "sentinel")).toBe(false);
      expect(leaked(haystack, s.original_sentences[0] ?? "")).toBe(true);
    },
  );

  test("refuses to replace a directory that is not a build", () => {
    const out = join(root, "not-a-build");
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "keep");
    expect(() => buildDist({ sections: [verified()], outDir: out, ...stamp })).toThrow(
      "not a previous build",
    );
    expect(readdirSync(out)).toEqual(["keep.txt"]);
  });

  test("replaces a previous build, and a failed build leaves it intact", () => {
    const parent = join(root, "atomic");
    const out = join(parent, "dist");
    const s = verified();
    buildDist({ sections: [s], outDir: out, ...stamp });
    buildDist({ sections: [s], outDir: out, ...stamp, buildDate: "2026-02-02" });
    expect(readFileSync(join(out, "json", s.commentary_id, "index.json"), "utf8")).toContain(
      "2026-02-02",
    );
    const before = contents(out);
    expect(() => buildDist({ sections: [s, s], outDir: out, ...stamp })).toThrow("UNIQUE");
    expect(contents(out)).toEqual(before);
    expect(readdirSync(parent)).toEqual(["dist"]);
    expect(existsSync(join(out, DATABASE_FILE))).toBe(true);
  });
});

test("a build that fails validation leaves the old one in place", () => {
  const out = join(root, "invalid", "dist");
  const s = verified();
  buildDist({ sections: [s], outDir: out, ...stamp });
  const before = contents(out);
  expect(() =>
    buildDist({ sections: [s], outDir: out, ...stamp, validate: () => ["bad row"] }),
  ).toThrow(/bad row/);
  expect(contents(out)).toEqual(before);
  expect(readdirSync(join(root, "invalid"))).toEqual(["dist"]);
});

test("a verified section ships its final text but not the drafts it replaced", () => {
  const s = structuredClone(verified());
  const first = s.rounds[0];
  if (!first) throw new Error("the test section has no rounds");
  s.rounds.unshift({ ...structuredClone(first), modern_text: "Replaced draft sentinel" });
  const out = join(root, "replaced");
  buildDist({ sections: [s], outDir: out, ...stamp });
  expect(validateDist(out, [s])).toEqual([]);
  expect(leaked(contents(out), "Replaced draft sentinel")).toBe(false);
  expect(leaked(contents(out), s.modern_text ?? "")).toBe(true);
});

describe("validateDist", () => {
  /** A build of one verified and one withheld section, then edited by `sql`. */
  function tampered(name: string, sql: string, id: (a: string, b: string) => string): string[] {
    const a = verified();
    const b: SectionState = { ...structuredClone(a), id: `${a.id}-copy`, status: "withheld" };
    const out = join(root, `tamper-${name}`);
    buildDist({ sections: [a, b], outDir: out, ...stamp });
    const db = new Database(join(out, DATABASE_FILE));
    expect(db.query(sql).run(id(a.id, b.id)).changes).toBeGreaterThan(0);
    db.close();
    return validateDist(out, [a, b]);
  }

  test("reports modern text on an unverified section", () => {
    const problems = tampered(
      "modern",
      "UPDATE sections SET modern_text = 'x' WHERE id = ?",
      (_, b) => b,
    );
    expect(problems.join("\n")).toContain("modern_text must be null");
  });

  test("reports a changed original", () => {
    const problems = tampered(
      "original",
      "UPDATE sections SET original_text = original_text || '!' WHERE id = ?",
      (a) => a,
    );
    expect(problems.join("\n")).toContain("original_text differs");
  });

  test("reports a leaked round text", () => {
    const problems = tampered(
      "round",
      "UPDATE rounds SET modern_text = 'x' WHERE section_id = ?",
      (_, b) => b,
    );
    expect(problems.join("\n")).toContain("rounds leak");
  });

  test.each([
    ["flag", "rounds", "flags", '[{"type":"changed","detail":"x"}]', "rounds leak"],
    ["note", "rounds", "notes", '[{"about":"changed","note":"x"}]', "rounds leak"],
    ["gpt", "gpt", "flags", '[{"type":"changed","detail":"x"}]', "gpt rows leak"],
  ])("reports a leaked %s comment", (name, table, column, value, message) => {
    const problems = tampered(
      `comment-${name}`,
      `UPDATE ${table} SET ${column} = '${value}' WHERE section_id = ?`,
      (_, b) => b,
    );
    expect(problems.join("\n")).toContain(message);
  });

  test("reports modern text that no longer matches its hash, and a stale JSON tree", () => {
    const problems = tampered(
      "hash",
      "UPDATE sections SET modern_text = 'x' WHERE id = ?",
      (a) => a,
    ).join("\n");
    expect(problems).toContain("does not match text_hash");
    expect(problems).toContain("differs from SQLite");
  });
});
