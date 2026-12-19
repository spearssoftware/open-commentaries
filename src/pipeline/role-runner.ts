// Runs a Claude role through the isolated local CLI: the role file's body is the system prompt,
// the packet goes in verbatim as the user message, and nothing from the repo reaches the model.
import { runClaude } from "../models/claude.ts";
import { MODELS } from "../models/models.ts";
import type { ModelResult } from "../models/runner.ts";
import type { Packet } from "./packet.ts";
import {
  AGENTS_DIR,
  OUTPUT_SCHEMAS,
  parseRole,
  type Role,
  type RoleFile,
  roleBody,
  roleFileText,
} from "./roles.ts";

/** Pinned so every call, and every recorded result, uses the same reasoning effort. */
export const ROLE_EFFORT = "high";

export interface LoadedRole extends RoleFile {
  system: string;
}

const loaded = new Map<string, LoadedRole>();

/** Reads a role file once per process, so the version recorded is the version that ran. */
export function loadRole(role: Role, dir = AGENTS_DIR): LoadedRole {
  const key = `${dir}:${role}`;
  const cached = loaded.get(key);
  if (cached) return cached;
  const text = roleFileText(role, dir);
  const entry = { ...parseRole(role, text), system: roleBody(text) };
  loaded.set(key, entry);
  return entry;
}

export const roleSystemPrompt = (role: Role, dir = AGENTS_DIR): string =>
  loadRole(role, dir).system;

export interface RoleRun<T> extends ModelResult<T> {
  roleVersion: string;
  effort: string;
}

export interface RoleOptions {
  /** Throws to reject an output; the rejection counts toward the call's retries. */
  accept?: (output: unknown) => void;
  /** Validate against another role's schema, e.g. `probe` for the isolation probe. */
  schema?: keyof typeof OUTPUT_SCHEMAS;
  dir?: string;
}

export async function runRole<T = unknown>(
  role: Role,
  packet: Packet,
  options: RoleOptions = {},
): Promise<RoleRun<T>> {
  const file = loadRole(role, options.dir);
  if (!MODELS.claude.includes(file.model)) {
    throw new Error(
      `${role} role file asks for model family "${file.model}", but the runner uses ${MODELS.claude}; update config or the role file before running`,
    );
  }
  const result = await runClaude<T>({
    model: MODELS.claude,
    system: file.system,
    prompt: packet.text,
    schema: OUTPUT_SCHEMAS[options.schema ?? role],
    mode: "text",
    effort: ROLE_EFFORT,
    accept: options.accept,
  });
  return { ...result, roleVersion: file.version, effort: ROLE_EFFORT };
}
