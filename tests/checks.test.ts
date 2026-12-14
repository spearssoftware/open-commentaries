import { describe, expect, test } from "bun:test";
import { readGlossaries } from "../src/glossary/check.ts";
import { blockingFailures, runCodeChecks } from "../src/pipeline/checks.ts";
import { reconcile } from "../src/pipeline/ledger.ts";
import { locate } from "../src/pipeline/store.ts";
import { countForms, countPhrase, outsideQuotes } from "../src/pipeline/text.ts";
import type { Extraction } from "../src/types.ts";
import { pristine } from "./support.ts";

const g = readGlossaries();
const s = pristine(locate("John.1.6-John.1.14").state);
const names = new Set(["nicodemus"]);
const isName = (w: string) => names.has(w.toLowerCase());
const failing = (text: string) =>
  blockingFailures(runCodeChecks(s, text, g, isName)).map((c) => c.check);

describe("code checks", () => {
  test("the original passes every blocking check", () => {
    expect(failing(s.original_text)).toEqual([]);
  });

  test("a dropped reference blocks", () => {
    expect(failing(s.original_text.replace("1Pe 1:23", ""))).toEqual(["references"]);
  });

  test("a lost protected word blocks", () => {
    expect(failing(s.original_text.replace("Christ", "He"))).toContain("protected_words");
  });

  test("a new name blocks, a sentence-initial common word does not", () => {
    const text = `Nicodemus came. Because of this the Pharisaic party said so. ${s.original_text}`;
    expect(failing(text)).toEqual(["new_proper_nouns"]);
    const detail = runCodeChecks(s, text, g, isName).find((c) => c.check === "new_proper_nouns");
    expect(detail?.detail).toContain("Nicodemus");
    expect(detail?.detail).toContain("Pharisaic");
    expect(detail?.detail).not.toContain("Because");
  });

  test("a plural possessive in the original covers the plain plural", () => {
    const plural = {
      ...s,
      original_text: `He foretells his death by the Jews' malice. ${s.original_text}`,
    };
    const text = `He foretells his death through the malice of the Jews. ${s.original_text}`;
    expect(blockingFailures(runCodeChecks(plural, text, g, isName))).toEqual([]);
  });

  test("a quotation must stay verbatim", () => {
    const quoted = { ...s, quotes: [{ ...quote, span: "Christ was the true Light" }] };
    expect(blockingFailures(runCodeChecks(quoted, s.original_text, g, isName))).toEqual([]);
    const changed = s.original_text.replace(
      "Christ was the true Light",
      "Christ was the real Light",
    );
    expect(
      blockingFailures(runCodeChecks(quoted, changed, g, isName)).map((c) => c.check),
    ).toContain("quotations");
  });

  test("length outside 0.7–1.3 warns", () => {
    const short = runCodeChecks(s, s.original_text.slice(0, 200), g, isName);
    expect(short.find((c) => c.check === "length_ratio")?.result).toBe("warn");
  });
});

const quote = {
  span: "",
  osis: null,
  source: "code" as const,
  kjv_match: "exact" as const,
  kjv_text: null,
  bsb_text: null,
  bsb_note: null,
};

describe("text helpers", () => {
  test("countPhrase counts whole words only", () => {
    expect(countPhrase("men and women, menial", "men", false)).toBe(1);
  });
  test("outsideQuotes blanks quotation spans", () => {
    expect(outsideQuotes("He said, Christ is Lord, to men", ["Christ is Lord"])).not.toContain(
      "Christ",
    );
  });
});

describe("ledger", () => {
  const idea = (text: string, sentences: number[], strength = "none") => ({
    text,
    modality: "assertion" as const,
    strength,
    referents: [],
    sentences,
  });
  const ex = (by: Extraction["by"], ideas: ReturnType<typeof idea>[]): Extraction => ({
    by,
    packet_hash: "h",
    role_version: "v",
    ideas,
    quote_spans: [],
  });

  test("matches by sentence and wording, keeps unmatched ideas, orders by sentence", () => {
    const ledger = reconcile([
      ex("extractor_1", [
        idea("the light shines in darkness", [2]),
        idea("John came as a witness", [0]),
      ]),
      ex("extractor_2", [
        idea("John came to be a witness", [0], "surely"),
        idea("grace is given freely", [5]),
      ]),
    ]);
    expect(ledger.map((i) => i.n)).toEqual([1, 2, 3]);
    expect(ledger[0]?.found_by).toEqual(["extractor_1", "extractor_2"]);
    expect(ledger[0]?.disputed).toBe(true);
    expect(ledger[0]?.alternative?.strength).toBe("surely");
    expect(ledger[1]?.found_by).toEqual(["extractor_1"]);
    expect(ledger[2]?.found_by).toEqual(["extractor_2"]);
  });

  test("ideas on different sentences never match", () => {
    const ledger = reconcile([
      ex("extractor_1", [idea("John came as a witness", [0])]),
      ex("extractor_2", [idea("John came as a witness", [3])]),
    ]);
    expect(ledger).toHaveLength(2);
  });
});

describe("protected word counts", () => {
  test("a possessive counts once, not as both forms", () => {
    const original = `Observe Christ's disregard. ${s.original_text}`;
    const withPossessive = { ...s, original_text: original };
    const modern = `Notice how Christ disregarded it. ${s.original_text}`;
    expect(
      blockingFailures(runCodeChecks(withPossessive, modern, g, isName)).map((c) => c.check),
    ).not.toContain("protected_words");
  });

  test("countForms prefers the longer form", () => {
    expect(countForms("Christ's word and Christ", ["Christ", "Christ's"], true)).toBe(2);
    expect(countForms("the Jews and Jews", ["the Jews", "Jews"], true)).toBe(2);
  });
});
