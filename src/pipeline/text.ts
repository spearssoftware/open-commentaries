// Small text helpers shared by the code checks and the ledger.
import { createHash } from "node:crypto";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The text with every quotation span blanked out, so word counts skip Henry's quotations. */
export function outsideQuotes(text: string, spans: string[]): string {
  let out = squash(text);
  for (const span of [...spans].sort((a, b) => b.length - a.length)) {
    const s = squash(span);
    if (s) out = out.split(s).join(" ");
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word occurrences of a word or phrase. */
export function countPhrase(text: string, phrase: string, caseSensitive: boolean): number {
  const re = new RegExp(
    String.raw`(?<![\w'])${escapeRe(phrase)}(?![\w])`,
    caseSensitive ? "g" : "gi",
  );
  return [...text.matchAll(re)].length;
}

/**
 * Whole-word occurrences of any of several forms, counted once each: longer forms match first,
 * so "Christ's" is not also counted as "Christ", nor "the Jews" as "Jews".
 */
export function countForms(text: string, forms: string[], caseSensitive: boolean): number {
  const alts = [...new Set(forms)].sort((a, b) => b.length - a.length).map(escapeRe);
  if (!alts.length) return 0;
  const re = new RegExp(
    String.raw`(?<![\w'])(?:${alts.join("|")})(?![\w])`,
    caseSensitive ? "g" : "gi",
  );
  return [...text.matchAll(re)].length;
}

export function tokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z]+/g) ?? [];
}

/** Capitalized words that are not the first word of a sentence. */
export function midSentenceCapitals(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of squash(text).matchAll(/(^|[.!?;:]["')\]]?\s+|\s|["'([—–-])([A-Z][a-zA-Z']*)/g)) {
    const before = m[1] ?? "";
    const word = (m[2] ?? "").replace(/'s?$/, "");
    const sentenceStart = before === "" || /[.!?]/.test(before);
    if (!sentenceStart && word !== "I") found.add(word);
  }
  return found;
}

/** Every capitalized word, wherever it stands. */
export function allCapitals(text: string): Set<string> {
  return new Set(
    (squash(text).match(/\b[A-Z][a-zA-Z']*/g) ?? []).map((w) => w.replace(/'s?$/, "")),
  );
}
