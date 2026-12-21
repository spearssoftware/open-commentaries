// Per-test setup for suites that drive the stub `claude`: a fresh TMPDIR holding the scripted
// replies, and the environment the stubs insist on.
import { afterAll, beforeEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StubResponse } from "./common.ts";

export function useStubClaude(): void {
  const originalTmp = process.env.TMPDIR;
  const roots: string[] = [];
  process.env.CLAUDE_BIN = join(import.meta.dir, "claude");
  process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";

  beforeEach(() => {
    const root = mkdtempSync(join(originalTmp ?? tmpdir(), "oc-harness-test-"));
    roots.push(root);
    process.env.TMPDIR = root;
    mkdirSync(join(root, "oc-stub"));
  });

  afterAll(() => {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
}

export const stubTmp = (): string => process.env.TMPDIR as string;

export function scriptClaude(responses: StubResponse[]): void {
  writeFileSync(join(stubTmp(), "oc-stub", "claude.json"), JSON.stringify(responses));
}

export function claudeCalls(): { args: string[]; stdin: string; system: string; model: string }[] {
  const log = join(stubTmp(), "oc-stub", "claude.calls.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
