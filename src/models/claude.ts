import { childEnv } from "./env.ts";
import {
  CliError,
  checkOutput,
  IsolationError,
  MalformedOutputError,
  type ModelCall,
  type ModelResult,
  parseJsonLines,
  runIsolated,
  spawnCli,
  summarize,
  type Usage,
} from "./runner.ts";

/** --json-schema adds this one tool; nothing else may be present. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

function claudeArgs(call: ModelCall): string[] {
  return [
    "-p",
    "--safe-mode",
    "--restricted",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--tools",
    "",
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--model",
    call.model,
    "--system-prompt",
    call.system,
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
    ...(call.effort ? ["--effort", call.effort] : []),
    ...(call.mode === "text" ? [] : ["--json-schema", JSON.stringify(call.schema)]),
  ];
}

type Event = Record<string, unknown>;

const listed = (init: Event, key: string): unknown[] => {
  const value = init[key];
  if (!Array.isArray(value)) {
    throw new IsolationError(`claude init event has no ${key} list; cannot confirm isolation`);
  }
  return value;
};

/**
 * A usage-limit or API failure that the CLI reports as ordinary reply text. It applies only to
 * replies with no `{`: prose around JSON is a malformed reply, whatever words it uses. A reply
 * that opens with a numbered API error is a failure even when its body is JSON.
 */
const LIMIT_TEXT =
  /usage limit|rate limit|limit (reached|exceeded)|api error|overloaded|credit balance/i;
const API_ERROR = /^api error: \d{3}\b/i;

/** Checks the session's tools and extensions and returns the model it runs. */
function checkInit(init: Event | undefined, text: boolean): string {
  if (!init) throw new IsolationError("claude emitted no init event; cannot confirm isolation");
  // Built-in plugins ship inside the CLI and cannot be turned off; anything installed can.
  if ("plugins" in init) {
    if (!Array.isArray(init.plugins))
      throw new IsolationError("claude init event has a malformed plugins list");
    const installed = init.plugins.filter((p) => (p as Event | null)?.path !== "builtin");
    if (installed.length) {
      const names = installed.map((p) => String((p as Event | null)?.name ?? p));
      throw new IsolationError(`claude started with installed plugins [${names.join(", ")}]`);
    }
  }
  const extraTools = listed(init, "tools").filter((t) => text || t !== STRUCTURED_OUTPUT_TOOL);
  const nonEmpty = ["mcp_servers", "slash_commands", "skills"].filter(
    (key) => listed(init, key).length > 0,
  );
  if (extraTools.length || nonEmpty.length) {
    throw new IsolationError(
      `claude started with tools [${extraTools.join(", ")}] and non-empty ${nonEmpty.join(", ") || "nothing else"}`,
    );
  }
  if (typeof init.model !== "string")
    throw new CliError("claude init event does not name its model");
  return init.model;
}

function checkHooks(events: Event[]): void {
  const hook = events.find(
    (e) => e.type === "system" && typeof e.subtype === "string" && e.subtype.startsWith("hook"),
  );
  if (hook) throw new IsolationError(`claude ran a hook (${String(hook.subtype)})`);
}

function checkToolUse(events: Event[], text: boolean): void {
  for (const e of events) {
    if (e.type !== "assistant") continue;
    const content = ((e.message as Event | undefined)?.content as Event[] | undefined) ?? [];
    for (const block of content) {
      const type = typeof block.type === "string" ? block.type : "";
      const structured = type === "tool_use" && block.name === STRUCTURED_OUTPUT_TOOL && !text;
      if (type.endsWith("tool_use") && !structured) {
        throw new IsolationError(`claude called tool ${String(block.name ?? type)}`);
      }
    }
  }
}

const FENCED = /^```(?:json)?\s*([\s\S]*?)\s*```$/;

/** The reply must be exactly one JSON object, optionally inside one surrounding code fence. */
function parseTextReply(result: unknown): unknown {
  if (typeof result !== "string") throw new MalformedOutputError("claude result has no text");
  const trimmed = result.trim();
  const body = (FENCED.exec(trimmed)?.[1] ?? trimmed).trim();
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  } catch {
    // Falls through to the shared failure below.
  }
  if (API_ERROR.test(trimmed) || (!trimmed.includes("{") && LIMIT_TEXT.test(trimmed))) {
    throw new CliError(`claude reported a limit or API error: ${summarize(trimmed)}`);
  }
  throw new MalformedOutputError(
    "claude reply is not exactly one JSON object (no text before or after it)",
  );
}

function usageOf(final: Event): Usage {
  const usage = (final.usage as Record<string, number> | undefined) ?? {};
  return {
    inputTokens: usage.input_tokens ?? null,
    outputTokens: usage.output_tokens ?? null,
    cachedInputTokens: usage.cache_read_input_tokens ?? null,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? null,
    costUsd: typeof final.total_cost_usd === "number" ? final.total_cost_usd : null,
  };
}

export async function runClaude<T = unknown>(call: ModelCall): Promise<ModelResult<T>> {
  const bin = process.env.CLAUDE_BIN ?? "claude";
  const env = childEnv();
  return runIsolated<T>("claude", bin, env, async ({ work }) => {
    const { stdout, stderr, exitCode } = await spawnCli([bin, ...claudeArgs(call)], {
      stdin: call.prompt,
      cwd: work,
      env,
    });
    const events = parseJsonLines("claude", stdout);
    const final = events.find((e) => e.type === "result");
    if (exitCode !== 0 && !final) {
      throw new CliError(`claude exited ${exitCode}: ${summarize(stderr || stdout)}`);
    }
    checkHooks(events);
    const text = call.mode === "text";
    const model = checkInit(
      events.find((e) => e.type === "system" && e.subtype === "init"),
      text,
    );
    checkToolUse(events, text);
    if (!final) throw new CliError(`claude produced no result event: ${summarize(stderr)}`);
    const usage = usageOf(final);
    const reply = typeof final.result === "string" ? final.result : undefined;
    try {
      if (final.subtype !== "success" || final.is_error === true) {
        const detail = summarize(String(final.result ?? final.subtype ?? stderr));
        if (String(final.subtype).includes("structured_output")) {
          throw new MalformedOutputError(`claude could not produce schema output: ${detail}`);
        }
        throw new CliError(`claude returned ${String(final.subtype)}: ${detail}`);
      }
      const parsed = text ? parseTextReply(final.result) : final.structured_output;
      if (parsed === undefined) {
        throw new MalformedOutputError("claude result has no structured_output");
      }
      const output = checkOutput<T>(parsed, call.schema);
      call.accept?.(output);
      return { output, model, usage, reply };
    } catch (error) {
      if (error instanceof MalformedOutputError) {
        error.reply = reply ?? null;
        error.usage = usage;
      }
      throw error;
    }
  });
}
