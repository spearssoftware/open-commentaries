// The re-check sample: a seeded random pick of agent_verified sections (spec "Re-checks").
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./roles.ts";
import { bookSections, inChapters, parseChapters } from "./store.ts";

/** A small seeded PRNG (mulberry32) so a sample can be reproduced from its seed. */
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Sample {
  picked: string[];
  from: number;
}

/** Picks and writes `<samplesDir>/<book>-<chapters>-<seed>.json`. */
export function sampleSections(
  book: string,
  chapterArg: string,
  percent: number,
  seed: number,
  dataDir?: string,
  samplesDir = join(ROOT, "samples"),
): Sample {
  const chapters = parseChapters(chapterArg);
  const verified = bookSections(book, dataDir)
    .map((l) => l.state)
    .filter((s) => inChapters(s, chapters) && s.status === "agent_verified")
    .map((s) => s.id);
  const rand = mulberry32(seed);
  const shuffled = [...verified];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j] as string, shuffled[i] as string];
  }
  const picked = shuffled.slice(0, Math.ceil((verified.length * percent) / 100)).sort();
  mkdirSync(samplesDir, { recursive: true });
  writeFileSync(
    join(samplesDir, `${book}-${chapterArg}-${seed}.json`),
    `${JSON.stringify({ book, chapters: chapterArg, percent, seed, from: verified.length, sections: picked }, null, 2)}\n`,
  );
  return { picked, from: verified.length };
}
