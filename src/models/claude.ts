import { parseReply } from "../pipeline/packet.ts";
import { childEnv } from "./env.ts";
import {
  acceptOutput,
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

/** Checks the session's tools and extensions and returns the model it runs. */
function checkInit(init: Event | undefined, text: boolean): string {
  if (!init) throw new IsolationError("claude emitted no init event; cannot confirm isolation");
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

function checkToolUse(events: Event[], text: boolean): void {
  for (const e of events) {
    if (e.type !== "assistant") continue;
    const content = ((e.message as Event | undefined)?.content as Event[] | undefined) ?? [];
    for (const block of content) {
      if (block.type === "tool_use" && (text || block.name !== STRUCTURED_OUTPUT_TOOL)) {
        throw new IsolationError(`claude called tool ${String(block.name)}`);
      }
    }
  }
}

function parseTextReply(result: unknown): unknown {
  if (typeof result !== "string") throw new MalformedOutputError("claude result has no text");
  try {
    return parseReply(result);
  } catch (error) {
    throw new MalformedOutputError(
      `claude reply is not a JSON object: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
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
    const text = call.mode === "text";
    const model = checkInit(
      events.find((e) => e.type === "system" && e.subtype === "init"),
      text,
    );
    checkToolUse(events, text);
    if (!final) throw new CliError(`claude produced no result event: ${summarize(stderr)}`);
    if (final.subtype !== "success" || final.is_error === true) {
      const detail = summarize(String(final.result ?? final.subtype ?? stderr));
      if (String(final.subtype).includes("structured_output")) {
        throw new MalformedOutputError(`claude could not produce schema output: ${detail}`);
      }
      throw new CliError(`claude returned ${String(final.subtype)}: ${detail}`);
    }
    const reply = text ? parseTextReply(final.result) : final.structured_output;
    if (reply === undefined) {
      throw new MalformedOutputError("claude result has no structured_output");
    }
    const output = checkOutput<T>(reply, call.schema);
    acceptOutput(output, call.accept);
    const usage = (final.usage as Record<string, number> | undefined) ?? {};
    return {
      output,
      model,
      usage: {
        inputTokens: usage.input_tokens ?? null,
        outputTokens: usage.output_tokens ?? null,
        cachedInputTokens: usage.cache_read_input_tokens ?? null,
      },
    };
  });
}
