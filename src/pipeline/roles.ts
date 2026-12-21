// The Claude roles (docs/specs/modernization.md, "Agents"): their files, versions, and the JSON
// each must return. Role files live in .claude/agents/ and carry a `version:` line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonSchema } from "../models/schema.ts";
import { FLAG_TYPES, IDEA_VERDICTS, MODALITIES } from "../types.ts";

export const ROOT = join(import.meta.dir, "../..");
export const AGENTS_DIR = join(ROOT, ".claude/agents");

export const ROLE_FILES = {
  extractor: "idea-extractor",
  modernizer: "modernizer",
  checker: "checker",
  mutator: "mutator",
} as const;
export type Role = keyof typeof ROLE_FILES;

/**
 * The one tool every role file lists. A role file must name an explicit allowlist (an empty or
 * unrecognized list spawns nothing), so it names a tool that cannot read files and has no
 * read-back: ReportFindings only posts to the host UI, and no role can read what it posts.
 */
export const ROLE_TOOL = "ReportFindings";
/** The harness's own reply channel from a subagent to the driver; a probe may report it. */
export const REPLY_TOOLS = ["SubagentHandback"];
export const ROLES = Object.keys(ROLE_FILES) as Role[];

export interface RoleFile {
  name: string;
  version: string;
  model: string;
  tools: string[];
}

function frontMatter(text: string): Record<string, string> {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) throw new Error("role file has no front matter");
  const out: Record<string, string> = {};
  for (const line of (m[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export const roleFileText = (role: Role, dir = AGENTS_DIR): string =>
  readFileSync(join(dir, `${ROLE_FILES[role]}.md`), "utf8");

/** A role file without its front matter: the instructions the role runs under. */
export const roleBody = (text: string): string => text.replace(/^---\n[\s\S]*?\n---\n*/, "");

export const readRole = (role: Role, dir = AGENTS_DIR): RoleFile =>
  parseRole(role, roleFileText(role, dir));

export function parseRole(role: Role, text: string): RoleFile {
  const fm = frontMatter(text);
  const { name, version, model } = fm;
  if (!name || !version || !model)
    throw new Error(`${role}: front matter needs name, version, model`);
  return {
    name,
    version,
    model,
    tools: (fm.tools ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  };
}

export function roleVersions(dir = AGENTS_DIR): Record<string, string> {
  return Object.fromEntries(ROLES.map((r) => [r, readRole(r, dir).version]));
}

const str: JsonSchema = { type: "string" };
const int: JsonSchema = { type: "integer" };
const strings: JsonSchema = { type: "array", items: str };
const obj = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const idea = obj({
  text: str,
  modality: { type: "string", enum: [...MODALITIES] },
  strength: str,
  referents: strings,
  sentences: { type: "array", items: int },
});

export const OUTPUT_SCHEMAS: Record<Role | "probe", JsonSchema> = {
  extractor: obj({
    packet_hash: str,
    ideas: { type: "array", items: idea, minItems: 1 },
    quote_spans: strings,
  }),
  modernizer: obj({
    packet_hash: str,
    modern_heading: str,
    modern_text: str,
    flag_notes: {
      type: "array",
      items: obj({ type: { type: "string", enum: [...FLAG_TYPES] }, idea: int, note: str }),
    },
    typo_notes: str,
    cannot_modernize: str,
  }),
  checker: obj({
    packet_hash: str,
    judgments: {
      type: "array",
      items: obj({ idea: int, verdict: { type: "string", enum: [...IDEA_VERDICTS] }, detail: str }),
    },
    added: strings,
    disputed_rulings: {
      type: "array",
      items: obj({
        idea: int,
        modality: { type: "string", enum: [...MODALITIES] },
        strength: str,
        note: str,
      }),
    },
    warning_rulings: {
      type: "array",
      items: obj({
        check: str,
        ruling: { type: "string", enum: ["accepted", "rejected"] },
        detail: str,
      }),
    },
    voice: str,
    dated_view: { type: "boolean" },
  }),
  mutator: obj({
    packet_hash: str,
    mutated_text: str,
    idea: int,
    description: str,
  }),
  probe: obj({ packet_hash: str, tools: strings, file_line: str, found: str }),
};
