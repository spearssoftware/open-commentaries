// Shared setup for the pipeline scripts: glossaries, their hash, role versions, and the record
// context for a role.
import { contentHash, type Glossaries, readGlossaries, unapproved } from "../glossary/check.ts";
import type { SectionState } from "../types.ts";
import {
  type RecordContext,
  recordCheck,
  recordExtraction,
  recordModernization,
  recordRecheck,
} from "./record.ts";
import { type Role, readRole, roleVersions } from "./roles.ts";
import { nextStep } from "./settle.ts";
import { sha256 } from "./text.ts";

export function glossariesOrDie(): Glossaries {
  const g = readGlossaries();
  const missing = unapproved(g);
  if (missing.length) throw new Error(`Unapproved glossaries: ${missing.join(", ")}`);
  return g;
}

export const glossaryHash = (g: Glossaries): string =>
  sha256([g.locked, g.drift, g.strength].map(contentHash).join("\n"));

/** What `just record` and the runner call for each reply kind; a recheck is judged by the checker. */
export const RECORDERS = {
  extractor: { role: "extractor", fn: recordExtraction },
  modernizer: { role: "modernizer", fn: recordModernization },
  checker: { role: "checker", fn: recordCheck },
  recheck: { role: "checker", fn: recordRecheck },
} as const;

/** `used` carries the role version and model ID a call actually ran with, when they are known. */
export function recordContext(
  role: Role,
  g = glossariesOrDie(),
  used: { roleVersion?: string; model?: string } = {},
): RecordContext {
  const r = readRole(role);
  return {
    glossaries: g,
    glossaryHash: glossaryHash(g),
    roleVersion: used.roleVersion ?? r.version,
    model: used.model ?? r.model,
    now: new Date().toISOString(),
  };
}

/**
 * Why a section's results are out of date (spec "Prompt or glossary change"), or null. Only
 * sections with results can be stale.
 */
export function staleReason(
  s: SectionState,
  current = roleVersions(),
  gHash = glossaryHash(glossariesOrDie()),
): string | null {
  const reasons: string[] = [];
  const used = s.provenance.role_versions;
  for (const role of ["extractor", "modernizer", "checker"] as const) {
    if (used[role] && used[role] !== current[role])
      reasons.push(`${role} ${used[role]} → ${current[role]}`);
  }
  if (s.provenance.glossary_hash && s.provenance.glossary_hash !== gHash)
    reasons.push("glossary changed");
  return reasons.length ? reasons.join("; ") : null;
}

export { nextStep };
