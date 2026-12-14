// Reconciles two independent idea extractions into the ledger (spec step 3). The ledger is the
// union: an idea found by either extractor is kept. Matched ideas whose modality or strength
// differ are marked disputed, for the checker to rule on.
import type { ExtractedIdea, Extraction, Idea, IdeaSource } from "../types.ts";
import { tokens } from "./text.ts";

const MATCH_THRESHOLD = 0.35;

function jaccard(a: string, b: string): number {
  const x = new Set(tokens(a));
  const y = new Set(tokens(b));
  if (!x.size && !y.size) return 1;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared);
}

const overlaps = (a: number[], b: number[]) =>
  (!a.length && !b.length) || a.some((i) => b.includes(i));

const normStrength = (s: string) => s.trim().toLowerCase() || "none";

export function matchScore(a: ExtractedIdea, b: ExtractedIdea): number {
  if (!overlaps(a.sentences, b.sentences)) return 0;
  return jaccard(a.text, b.text);
}

export function reconcile(extractions: Extraction[]): Idea[] {
  const [first, second, ...rest] = extractions;
  if (!first) return [];
  if (rest.length) throw new Error("reconcile takes at most two extractions");
  const pairs: { i: number; j: number; score: number }[] = [];
  if (second) {
    first.ideas.forEach((a, i) => {
      second.ideas.forEach((b, j) => {
        const score = matchScore(a, b);
        if (score >= MATCH_THRESHOLD) pairs.push({ i, j, score });
      });
    });
  }
  pairs.sort((p, q) => q.score - p.score || p.i - q.i || p.j - q.j);
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const merged: (Omit<Idea, "n"> & { order: number[] })[] = [];
  for (const { i, j } of pairs) {
    if (usedA.has(i) || usedB.has(j)) continue;
    usedA.add(i);
    usedB.add(j);
    const a = first.ideas[i] as ExtractedIdea;
    const b = second?.ideas[j] as ExtractedIdea;
    const disputed =
      a.modality !== b.modality || normStrength(a.strength) !== normStrength(b.strength);
    merged.push({
      text: a.text,
      modality: a.modality,
      strength: a.strength,
      referents: [...new Set([...a.referents, ...b.referents])],
      sentences: [...new Set([...a.sentences, ...b.sentences])].sort((x, y) => x - y),
      found_by: [first.by, second?.by as IdeaSource],
      disputed,
      ...(disputed
        ? { alternative: { text: b.text, modality: b.modality, strength: b.strength } }
        : {}),
      order: [Math.min(...a.sentences, 1e9), 0, i],
    });
  }
  const single = (e: Extraction, idea: ExtractedIdea, k: number, slot: number) =>
    merged.push({
      ...idea,
      found_by: [e.by],
      disputed: false,
      order: [Math.min(...idea.sentences, 1e9), slot, k],
    });
  first.ideas.forEach((idea, i) => {
    if (!usedA.has(i)) single(first, idea, i, 0);
  });
  second?.ideas.forEach((idea, j) => {
    if (!usedB.has(j)) single(second, idea, j, 1);
  });
  merged.sort((p, q) => {
    for (let k = 0; k < 3; k++) {
      const d = (p.order[k] ?? 0) - (q.order[k] ?? 0);
      if (d) return d;
    }
    return 0;
  });
  return merged.map(({ order: _order, ...idea }, n) => ({ n: n + 1, ...idea }));
}
