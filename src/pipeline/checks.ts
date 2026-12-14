// Code checks on a modern text (docs/specs/modernization.md, "Code checks"). Blocking failures
// send the text back to the modernizer; warnings go to the checker for a ruling.
import { BOOKS } from "../bible/books.ts";
import type { Glossaries } from "../glossary/check.ts";
import { loadQuoteSources } from "../ingest/kjvSpans.ts";
import { parsePlainReferences } from "../ingest/references.ts";
import type { CodeCheck, SectionState } from "../types.ts";
import {
  allCapitals,
  countPhrase,
  midSentenceCapitals,
  outsideQuotes,
  squash,
  tokens,
} from "./text.ts";

export const BLOCKING_CHECKS = ["references", "quotations", "new_proper_nouns", "protected_words"];

const LENGTH_MAX = 1.3;
const LENGTH_MIN = 0.7;
const NUMBER_WORDS = new Set(
  "one two three four five six seven eight nine ten eleven twelve twenty thirty forty fifty hundred thousand first second third fourth fifth sixth seventh twelfth".split(
    " ",
  ),
);

let names: Set<string> | undefined;

/** Words the KJV only ever capitalizes: a proper-noun list drawn from Scripture itself. */
export function properNames(): Set<string> {
  if (names) return names;
  const upper = new Set<string>();
  const lower = new Set<string>();
  for (const { text } of loadQuoteSources().kjv.values()) {
    for (const w of text.match(/[A-Za-z]+/g) ?? []) {
      (w[0] === w[0]?.toUpperCase() ? upper : lower).add(w.toLowerCase());
    }
  }
  names = new Set([...upper].filter((w) => !lower.has(w)));
  for (const b of BOOKS) names.add(b.name.toLowerCase());
  return names;
}

const sectionBook = (s: SectionState) => s.osis_start.split(".")[0] ?? "";

function referenceSet(text: string, s: SectionState): Set<string> {
  return new Set(parsePlainReferences(text, sectionBook(s), s.chapter).map((r) => r.osis));
}

export function quoteSpans(s: SectionState): string[] {
  return s.quotes.map((q) => q.span);
}

const result = (ok: boolean, failAs: "fail" | "warn") => (ok ? "pass" : failAs);

export function runCodeChecks(
  s: SectionState,
  modern: string,
  g: Glossaries,
  isName: (word: string) => boolean = (w) => properNames().has(w.toLowerCase()),
): CodeCheck[] {
  const spans = quoteSpans(s);
  const original = s.original_text;
  const origOut = outsideQuotes(original, spans);
  const modOut = outsideQuotes(modern, spans);
  const checks: CodeCheck[] = [];

  // Blocking: Scripture references.
  const origRefs = referenceSet(original, s);
  const modRefs = referenceSet(modern, s);
  const lostRefs = [...origRefs].filter((r) => !modRefs.has(r));
  const newRefs = [...modRefs].filter((r) => !origRefs.has(r));
  checks.push({
    check: "references",
    result: result(!lostRefs.length && !newRefs.length, "fail"),
    detail:
      lostRefs.length || newRefs.length
        ? `missing: ${lostRefs.join(", ") || "none"}; added: ${newRefs.join(", ") || "none"}. Keep every reference exactly as Henry wrote it.`
        : "every reference kept",
  });

  // Blocking: quotations verbatim.
  const flat = squash(modern);
  const lostQuotes = spans.filter((q) => !flat.includes(squash(q)));
  checks.push({
    check: "quotations",
    result: result(!lostQuotes.length, "fail"),
    detail: lostQuotes.length
      ? `not verbatim: ${lostQuotes.map((q) => `"${q}"`).join("; ")}`
      : "every quotation verbatim",
  });

  // Blocking: no new proper noun or title.
  const origCaps = allCapitals(original);
  const origWords = new Set(tokens(original));
  const midModern = midSentenceCapitals(modern);
  const added = [...allCapitals(modern)].filter((w) => {
    if (origCaps.has(w)) return false;
    if (midModern.has(w)) return true;
    return isName(w) && !origWords.has(w.toLowerCase());
  });
  checks.push({
    check: "new_proper_nouns",
    result: result(!added.length, "fail"),
    detail: added.length ? `not in the original: ${added.join(", ")}` : "none added",
  });

  // Blocking: protected words.
  const protectedEntries = g.locked.entries.filter((e) => e.kind === "protected");
  const lostProtected: string[] = [];
  for (const e of protectedEntries) {
    const caseSensitive = e.term !== e.term.toLowerCase();
    const count = (t: string) =>
      e.forms.reduce((n, f) => n + countPhrase(t, f, caseSensitive), 0) -
      // "the Jews" also lists "Jews"; count the bare form once.
      (e.forms.includes("the Jews") ? countPhrase(t, "the Jews", true) : 0);
    const before = count(origOut);
    const after = count(modOut);
    if (after < before) lostProtected.push(`${e.term} (${before} → ${after})`);
  }
  checks.push({
    check: "protected_words",
    result: result(!lostProtected.length, "fail"),
    detail: lostProtected.length
      ? `fewer than the original: ${lostProtected.join(", ")}`
      : "all kept",
  });

  // Warning: locked theological terms.
  const lostTerms = g.locked.entries
    .filter((e) => e.kind === "theological")
    .filter((e) => {
      const cs = e.term !== e.term.toLowerCase();
      const has = (t: string) => e.forms.some((f) => countPhrase(t, f, cs) > 0);
      return has(origOut) && !has(modOut);
    })
    .map((e) => e.term);
  checks.push({
    check: "locked_terms",
    result: result(!lostTerms.length, "warn"),
    detail: lostTerms.length
      ? `in the original, not in the modern text: ${lostTerms.join(", ")}`
      : "all present",
  });

  // Warning: proper nouns and numbers from the original that are missing.
  const modCaps = allCapitals(modern);
  const modWords = new Set(tokens(modern));
  const lostNames = [...midSentenceCapitals(original)].filter(
    (w) => !modCaps.has(w) && !modWords.has(w.toLowerCase()),
  );
  const refFree = (t: string) => t.replace(/\b\d+(?::\d+)?(?:\s*[-–]\s*\d+)?\b/g, " ");
  const origNums = new Set(tokens(refFree(origOut)).filter((w) => NUMBER_WORDS.has(w)));
  const lostNums = [...origNums].filter((w) => !modWords.has(w));
  checks.push({
    check: "names_and_numbers",
    result: result(!lostNames.length && !lostNums.length, "warn"),
    detail:
      lostNames.length || lostNums.length
        ? `missing: ${[...lostNames, ...lostNums].join(", ")}`
        : "all present",
  });

  // Warning: length ratio.
  const ratio = modern.length / Math.max(1, original.length);
  checks.push({
    check: "length_ratio",
    result: result(ratio <= LENGTH_MAX && ratio >= LENGTH_MIN, "warn"),
    detail: `modern/original = ${ratio.toFixed(2)} (allowed ${LENGTH_MIN}–${LENGTH_MAX}); long output often means added explanation, short output dropped content`,
  });

  // Warning: drift words left in.
  const drift = g.drift.entries
    .filter((e) => e.forms.some((f) => countPhrase(modOut, f, false) > 0))
    .map((e) => `${e.word} (${e.sense})`);
  checks.push({
    check: "drift_words",
    result: result(!drift.length, "warn"),
    detail: drift.length ? `still present: ${drift.join("; ")}` : "none",
  });

  // Warning: loose or unmatched quotations.
  const loose = s.quotes.filter((q) => q.kjv_match !== "exact").map((q) => `"${q.span}"`);
  checks.push({
    check: "loose_quotations",
    result: result(!loose.length, "warn"),
    detail: loose.length
      ? `kept verbatim, but they do not match the KJV exactly: ${loose.join("; ")}`
      : "none",
  });

  return checks;
}

export const blockingFailures = (checks: CodeCheck[]): CodeCheck[] =>
  checks.filter((c) => c.result === "fail" && BLOCKING_CHECKS.includes(c.check));
