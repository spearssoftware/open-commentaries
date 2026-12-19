// End-to-end tests of scripts/run.ts against the stub `claude`, on temp copies of section state.
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, maxSteps } from "../scripts/run.ts";
import { MODELS } from "../src/models/models.ts";
import { invariantProblems } from "../src/pipeline/invariants.ts";
import {
  buildPacket,
  checkerPacket,
  modernizerPacket,
  parseReply,
} from "../src/pipeline/packet.ts";
import { recordCheck, recordModernization } from "../src/pipeline/record.ts";
import { loadRole } from "../src/pipeline/role-runner.ts";
import { RECORDERS, recordContext } from "../src/pipeline/run.ts";
import { loadLimits, nextStep, settle } from "../src/pipeline/settle.ts";
import { locate } from "../src/pipeline/store.ts";
import type { SectionState } from "../src/types.ts";
import { PACKET_HASH, type StubResponse } from "./stubs/common.ts";
import { claudeCalls, scriptClaude, useStubClaude } from "./stubs/harness.ts";
import {
  checkerReply,
  ctx,
  draft,
  extracted,
  g,
  limits,
  pristine,
  verifiedSection,
} from "./support.ts";

useStubClaude();

const ID = "John.1.6-John.1.14";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Dirs {
  root: string;
  data: string;
  runs: string;
  samples: string;
}

/** A commentary directory holding the given sections, plus empty runs and samples directories. */
function workspace(...states: SectionState[]): Dirs {
  const root = mkdtempSync(join(tmpdir(), "oc-run-test-"));
  roots.push(root);
  const dirs = {
    root,
    data: join(root, "data"),
    runs: join(root, "runs"),
    samples: join(root, "samples"),
  };
  mkdirSync(join(dirs.data, "John"), { recursive: true });
  states.forEach((s, i) => {
    writeFileSync(
      join(dirs.data, "John", `${String(i).padStart(3, "0")}.json`),
      `${JSON.stringify(s, null, 2)}\n`,
    );
  });
  return dirs;
}

/** Drops the versions and hash the support helpers stamp, so the runner sees a fresh state. */
function unstamped(s: SectionState): SectionState {
  s.provenance.role_versions = {};
  s.provenance.glossary_hash = null;
  return s;
}

const flags = (d: Dirs) => [
  "--data",
  d.data,
  "--runs",
  d.runs,
  "--samples",
  d.samples,
  "--no-commit",
];

async function quiet(args: string[]): Promise<{ code: number; log: string; err: string }> {
  const log: string[] = [];
  const err: string[] = [];
  const original = { log: console.log, error: console.error };
  console.log = (...a: unknown[]) => void log.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    return { code: await main(args), log: log.join("\n"), err: err.join("\n") };
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
}

const idea = (text: string, sentences: number[]) => ({
  text,
  modality: "assertion",
  strength: "none",
  referents: [],
  sentences,
});

const extract: StubResponse = {
  output: {
    packet_hash: PACKET_HASH,
    ideas: [idea("John came to bear witness to Jesus.", [0]), idea("Men's minds are dark.", [1])],
    quote_spans: [],
  },
};

const modernize = (text: string): StubResponse => ({
  output: {
    packet_hash: PACKET_HASH,
    modern_heading: "",
    modern_text: text,
    flag_notes: [],
    typo_notes: "",
    cannot_modernize: "",
  },
});

const cannotModernize: StubResponse = {
  output: {
    packet_hash: PACKET_HASH,
    modern_heading: "",
    modern_text: "",
    flag_notes: [],
    typo_notes: "",
    cannot_modernize: "The original is too corrupt to read.",
  },
};

/** A checker reply that passes every idea, or changes the listed ones. */
const check = (changed: number[] = []): StubResponse => ({
  output: {
    packet_hash: PACKET_HASH,
    judgments: [1, 2].map((n) => ({
      idea: n,
      verdict: changed.includes(n) ? "changed" : "same",
      detail: "",
    })),
    added: [],
    disputed_rulings: [],
    warning_rulings: [{ check: "drift_words", ruling: "accepted", detail: "fine" }],
    voice: "",
    dated_view: false,
  },
});

const malformed: StubResponse = { raw: "this is not json" };

const fresh = (): SectionState => pristine(locate(ID).state);
const original = () => fresh().original_text;
const read = (d: Dirs, id = ID): SectionState => locate(id, d.data).state;
const usageLines = (d: Dirs) =>
  readFileSync(join(d.runs, "John.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const valid = (s: SectionState) => expect(invariantProblems(s)).toEqual([]);
const original_text = (d: Dirs) => read(d).original_text;

type Recorder = (typeof RECORDERS)[keyof typeof RECORDERS]["fn"];

/** Swaps what the loop calls to record a role's output; returns the undo. */
function patchRecorder(which: keyof typeof RECORDERS, fn: Recorder): () => void {
  const entry = RECORDERS[which] as { fn: Recorder };
  const original = entry.fn;
  entry.fn = fn;
  return () => {
    entry.fn = original;
  };
}

const sectionFile = (d: Dirs, i = 0) => join(d.data, "John", `${String(i).padStart(3, "0")}.json`);
const fileText = (d: Dirs, i = 0) => readFileSync(sectionFile(d, i), "utf8");

function gptFlagged(id?: string): SectionState {
  const s = unstamped(verifiedSection(id));
  s.status = "gpt_flagged";
  s.gpt.push({
    milestone: 1,
    text_hash: s.text_hash ?? "",
    model: "gpt-test",
    verdict: "flags",
    flags: [],
    packet_hash: "p",
    date: "2026-12-14T00:00:00Z",
  });
  s.external_flags.push({
    type: "changed",
    idea: 1,
    detail: "GPT: witness",
    origin: "gpt",
    status: "open",
  });
  return s;
}

describe("just run", () => {
  test("a section passes on the first round", async () => {
    const d = workspace(fresh());
    scriptClaude([extract, extract, modernize(original()), check()]);
    const { code, log, err } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code, err).toBe(0);
    const s = read(d);
    expect(s.status).toBe("agent_verified");
    expect(nextStep(s)).toBe("await_gpt");
    expect(claudeCalls()).toHaveLength(4);
    expect(log).toContain("agent_verified 1");
    const lines = usageLines(d);
    expect(lines.map((l) => [l.role, l.outcome])).toEqual([
      ["extractor", "ok"],
      ["extractor", "ok"],
      ["modernizer", "ok"],
      ["checker", "ok"],
    ]);
    expect(lines[2].model).toBe(MODELS.claude);
    expect(s.provenance.role_versions.modernizer).toBe(loadRole("modernizer").version);
    valid(s);
  });

  test("a section passes after one revision", async () => {
    const d = workspace(fresh());
    scriptClaude([
      extract,
      extract,
      modernize(original()),
      check([1]),
      modernize(`${original()} `),
      check(),
    ]);
    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);
    const s = read(d);
    expect(s.status).toBe("agent_verified");
    expect(s.rounds).toHaveLength(2);
    expect(claudeCalls()).toHaveLength(6);
    valid(s);
  });

  test("malformed output after retries is a pipeline error that the next run resets and runs", async () => {
    const d = workspace(fresh());
    scriptClaude([extract, extract, malformed, malformed, malformed]);
    const first = await quiet(["run", "John", "1", ...flags(d)]);
    expect(first.code).toBe(0);
    expect(first.log).toContain("pipeline_error 1");
    let s = read(d);
    expect(s.status).toBe("withheld");
    expect(s.tags).toContain("pipeline_error");
    valid(s);
    expect(usageLines(d).at(-1)?.outcome).toBe("malformed");

    scriptClaude([
      extract,
      extract,
      malformed,
      malformed,
      malformed,
      modernize(original()),
      check(),
    ]);
    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);
    s = read(d);
    expect(s.status).toBe("agent_verified");
    expect(s.tags).not.toContain("pipeline_error");
    expect(s.extractions).toHaveLength(2);
    expect(claudeCalls()).toHaveLength(7);
  });

  test("a pipeline error before both extractions resets from extract", async () => {
    const d = workspace(fresh());
    scriptClaude([malformed, malformed, malformed]);
    await quiet(["run", "John", "1", ...flags(d)]);
    expect(read(d).extractions).toHaveLength(0);
    scriptClaude([
      malformed,
      malformed,
      malformed,
      extract,
      extract,
      modernize(original()),
      check(),
    ]);
    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);
    expect(read(d).status).toBe("agent_verified");
  });

  test("cannot_modernize on a gpt_flagged section withholds it with a valid state", async () => {
    const start = gptFlagged();
    const d = workspace(start);
    expect(start.modern_text).not.toBeNull();
    scriptClaude([cannotModernize]);
    const { code, log } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(0);
    expect(log).toContain("cannot_modernize 1");
    const s = read(d);
    expect(s.status).toBe("withheld");
    expect(s.withheld_reason).toBe("modernizer: The original is too corrupt to read.");
    expect(s.modern_text).toBeNull();
    expect(s.tags).not.toContain("pipeline_error");
    valid(s);
  });

  test("a CLI error exits 2 and a resume repeats no recorded call", async () => {
    const d = workspace(fresh());
    scriptClaude([extract, extract, { fail: "usage limit reached" }]);
    const first = await quiet(["run", "John", "1", ...flags(d)]);
    expect(first.code).toBe(2);
    expect(first.err).toContain("usage limit reached");
    expect(first.err).toContain(
      `just run John 1 --data ${d.data} --runs ${d.runs} --samples ${d.samples} --no-commit`,
    );
    expect(read(d).extractions).toHaveLength(2);
    expect(usageLines(d).at(-1)?.outcome).toBe("cli_error");

    scriptClaude([
      extract,
      extract,
      { fail: "usage limit reached" },
      modernize(original()),
      check(),
    ]);
    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);
    expect(claudeCalls()).toHaveLength(5);
    expect(read(d).status).toBe("agent_verified");
  });

  test("an isolation error exits 3 with no resume command", async () => {
    const d = workspace(fresh());
    scriptClaude([{ ...extract, tool: "Bash" }]);
    const { code, err } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(3);
    expect(err).toContain("isolation check failed: report to Kevin");
    expect(err).not.toContain("just run");
    expect(usageLines(d).at(-1)?.outcome).toBe("isolation_error");
  });

  test("a gpt_flagged section ends agent_verified with its outside flag still open", async () => {
    const d = workspace(gptFlagged());
    scriptClaude([modernize(`${original()} `), check()]);
    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);
    const s = read(d);
    expect(s.status).toBe("agent_verified");
    expect(s.external_flags[0]?.status).toBe("open");
    expect(nextStep(s)).toBe("await_gpt");
    expect(claudeCalls()).toHaveLength(2);
    valid(s);
  });

  test("a section made by an older extractor is reset from extract and run again", async () => {
    const d = workspace(verifiedSection());
    scriptClaude([extract, extract, modernize(original()), check()]);
    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);
    expect(claudeCalls()).toHaveLength(4);
    expect(read(d).provenance.role_versions.extractor).toBe(loadRole("extractor").version);
  });

  test("sections with nothing to do cost no calls", async () => {
    const d = workspace(unstamped(verifiedSection()));
    scriptClaude([]);
    const { code, log } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(0);
    expect(log).toContain("unchanged 1");
    expect(claudeCalls()).toHaveLength(0);
  });
});

describe("just run: stops and guards", () => {
  const OTHERS = ["John.1.1-John.1.5", "John.1.15-John.1.18", "John.1.19-John.1.28"];
  const freshOf = (id: string) => pristine(locate(id).state);

  test("three pipeline errors in a row stop the run with exit 2", async () => {
    const d = workspace(fresh(), ...OTHERS.map(freshOf));
    scriptClaude(Array.from({ length: 9 }, () => malformed));
    const { code, err } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(2);
    expect(err).toContain(
      "3 sections in a row failed: check the CLI and logs, then rerun to resume:",
    );
    expect(err).toContain(
      `  just run John 1 --data ${d.data} --runs ${d.runs} --samples ${d.samples} --no-commit`,
    );
    expect(claudeCalls()).toHaveLength(9);
    expect(read(d, OTHERS[2]).tags).not.toContain("pipeline_error");
    expect(read(d, OTHERS[2]).extractions).toHaveLength(0);
  });

  test("a section that settles resets the count of errors in a row", async () => {
    const d = workspace(fresh(), freshOf(OTHERS[0] as string), freshOf(OTHERS[1] as string));
    const second = freshOf(OTHERS[0] as string);
    scriptClaude([
      malformed,
      malformed,
      malformed,
      extract,
      extract,
      modernize(second.original_text),
      check(),
      malformed,
      malformed,
      malformed,
    ]);
    const { code } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(0);
  });

  test("the step cap follows the limits", () => {
    expect(maxSteps({ checkerRounds: 5, codeBlockedInARow: 3 })).toBe(24);
    expect(maxSteps(loadLimits())).toBe(2 + loadLimits().checkerRounds * 4 + 2);
  });

  test("a section that uses every checker round is withheld by settle, not stopped by the cap", async () => {
    const d = workspace(fresh());
    const rounds = loadLimits().checkerRounds;
    scriptClaude([
      extract,
      extract,
      ...Array.from({ length: rounds }, () => [modernize(original()), check([1])]).flat(),
    ]);
    const { code, err } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code, err).toBe(0);
    const s = read(d);
    expect(s.status).toBe("withheld");
    expect(s.withheld_reason).toMatch(/round limit reached/);
    expect(s.rounds).toHaveLength(rounds);
    valid(s);
  });

  test("a recorder error that is not about the reply stops the run and records nothing", async () => {
    const d = workspace(unstamped(extracted()));
    const before = fileText(d);
    const undo = patchRecorder("modernizer", () => {
      throw new Error("state precondition");
    });
    try {
      scriptClaude([modernize(original())]);
      const { code, err } = await quiet(["run", "John", "1", ...flags(d)]);
      expect(err).toContain("state precondition");
      expect(code).toBe(1);
    } finally {
      undo();
    }
    expect(fileText(d)).toBe(before);
    expect(read(d).tags).not.toContain("pipeline_error");
    expect(claudeCalls()).toHaveLength(1);
  });

  test("a reply the recorder rejects three times becomes a pipeline error", async () => {
    const d = workspace(unstamped(extracted()));
    scriptClaude([modernize(""), modernize(""), modernize("")]);
    const { code } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(0);
    expect(read(d).tags).toContain("pipeline_error");
    expect(usageLines(d).at(-1)?.outcome).toBe("malformed");
  });

  test("the usage log carries purpose, cache and cost fields, and a malformed call's usage", async () => {
    const d = workspace(unstamped(extracted()));
    scriptClaude([modernize(""), modernize(""), modernize("")]);
    await quiet(["run", "John", "1", ...flags(d)]);
    const [line] = usageLines(d);
    expect(line.purpose).toBe("loop");
    expect(line.outcome).toBe("malformed");
    expect(line.usage).toEqual({
      inputTokens: 30,
      outputTokens: 15,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 9,
      costUsd: expect.closeTo(0.03),
    });
  });

  test("a call is logged even when recording it throws afterwards", async () => {
    const d = workspace(unstamped(extracted()));
    const original = RECORDERS.modernizer.fn;
    let calls = 0;
    const undo = patchRecorder("modernizer", (...args) => {
      if (calls++ === 0) return original(...args);
      throw new Error("disk full");
    });
    try {
      scriptClaude([modernize(original_text(d))]);
      const { code, err } = await quiet(["run", "John", "1", ...flags(d)]);
      expect(code).toBe(1);
      expect(err).toContain("disk full");
    } finally {
      undo();
    }
    expect(usageLines(d).map((l) => l.outcome)).toEqual(["ok"]);
  });

  test("a section with open outside flags is not reset from extract", async () => {
    const stale = gptFlagged();
    stale.provenance.role_versions.extractor = "old.v0";
    const d = workspace(stale);
    const before = fileText(d);
    scriptClaude([]);
    const { code, log } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(0);
    expect(log).toContain(
      "needs Kevin: its GPT flags reference idea numbers a fresh extraction would change",
    );
    expect(log).toContain("needs_kevin 1");
    expect(fileText(d)).toBe(before);
    expect(claudeCalls()).toHaveLength(0);
  });

  test("a pipeline-error section with open outside flags and no extractions is left alone", async () => {
    const broken = fresh();
    broken.external_flags.push({
      type: "changed",
      idea: 1,
      detail: "GPT: witness",
      origin: "gpt",
      status: "open",
    });
    broken.tags.push("pipeline_error");
    broken.status = "withheld";
    broken.withheld_reason = "pipeline error: extractor output malformed after retries: x";
    const d = workspace(broken);
    const before = fileText(d);
    scriptClaude([]);
    const { code, log } = await quiet(["run", "John", "1", ...flags(d)]);
    expect(code).toBe(0);
    expect(log).toContain("needs Kevin");
    expect(fileText(d)).toBe(before);
    expect(claudeCalls()).toHaveLength(0);
  });
});

describe("just run and the manual path", () => {
  const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
  const withoutTimestamps = (value: unknown): unknown => {
    if (typeof value === "string") return TIMESTAMP.test(value) ? "<timestamp>" : value;
    if (Array.isArray(value)) return value.map(withoutTimestamps);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutTimestamps(v)]));
    return value;
  };

  test("a gpt_flagged section ends in the state the manual packet, record, settle path leaves", async () => {
    const start = gptFlagged();
    const d = workspace(start);
    const manual = structuredClone(start);
    const used = (role: "modernizer" | "checker") =>
      recordContext(role, g, { roleVersion: loadRole(role).version, model: MODELS.claude });
    const modernized = modernize(`${original()} `);
    const checked = check();

    scriptClaude([modernized, checked]);
    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);

    const replay = (role: "modernizer" | "checker", response: StubResponse) => ({
      ...(response.output as object),
      packet_hash: buildPacket(manual, role, g).hash,
    });
    recordModernization(manual, replay("modernizer", modernized), used("modernizer"));
    recordCheck(manual, replay("checker", checked), used("checker"));
    settle(manual, loadLimits(), new Date().toISOString());

    expect(manual.status).toBe("agent_verified");
    expect(withoutTimestamps(read(d))).toEqual(withoutTimestamps(manual));
  });
});

describe("just run committing", () => {
  const git = (repo: string, ...args: string[]): string => {
    const r = Bun.spawnSync(["git", "-C", repo, ...args]);
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };

  function repoWith(...states: SectionState[]): Dirs {
    const d = workspace(...states);
    git(d.root, "init", "-q", "-b", "main");
    git(d.root, "config", "user.name", "Test");
    git(d.root, "config", "user.email", "test@example.com");
    git(d.root, "config", "commit.gpgsign", "false");
    for (const dir of [".claude/agents", "glossary", "config", "prompts", "runs", "samples"]) {
      mkdirSync(join(d.root, dir), { recursive: true });
      writeFileSync(join(d.root, dir, "keep"), "");
    }
    for (const dir of ["data", "runs", "samples"])
      writeFileSync(join(d.root, dir, "other.txt"), "a");
    git(d.root, "add", "-A");
    git(d.root, "commit", "-q", "-m", "Start");
    return d;
  }

  const committing = (d: Dirs) => [
    "--data",
    d.data,
    "--runs",
    d.runs,
    "--samples",
    d.samples,
    "--repo",
    d.root,
  ];

  test("refuses to run on main", async () => {
    const d = repoWith(gptFlagged());
    scriptClaude([]);
    const { code, err } = await quiet(["run", "John", "1", ...committing(d)]);
    expect(code).toBe(1);
    expect(err).toContain("refusing to run on main");
    expect(claudeCalls()).toHaveLength(0);
  });

  test("refuses a detached HEAD", async () => {
    const d = repoWith(gptFlagged());
    git(d.root, "switch", "-q", "--detach");
    scriptClaude([]);
    const { code, err } = await quiet(["run", "John", "1", ...committing(d)]);
    expect(code).toBe(1);
    expect(err).toContain("detached HEAD");
    expect(claudeCalls()).toHaveLength(0);
  });

  test.each([".claude/agents", "glossary", "config", "prompts"])(
    "refuses when %s has uncommitted changes",
    async (dir) => {
      const d = repoWith(gptFlagged());
      git(d.root, "switch", "-q", "-c", "feat/test");
      writeFileSync(join(d.root, dir, "edited"), "x");
      scriptClaude([]);
      const { code, err } = await quiet(["run", "John", "1", ...committing(d)]);
      expect(code).toBe(1);
      expect(err).toContain("uncommitted changes");
      expect(err).toContain(`${dir}/edited`);
      expect(claudeCalls()).toHaveLength(0);
    },
  );

  test("commits once per section outcome on a feature branch", async () => {
    const other = "John.1.1-John.1.5";
    const second = gptFlagged(other);
    const d = repoWith(gptFlagged(), second);
    git(d.root, "switch", "-q", "-c", "feat/test");
    scriptClaude([
      modernize(`${original()} `),
      check(),
      modernize(`${second.original_text} `),
      check(),
    ]);
    const { code, err } = await quiet(["run", "John", "1", ...committing(d)]);
    expect(code, err).toBe(0);
    expect(git(d.root, "log", "--format=%s")).toBe(
      [`Settle ${other}: agent_verified`, `Settle ${ID}: agent_verified`, "Start"].join("\n"),
    );
    expect(git(d.root, "log", "--format=%B")).not.toMatch(/Co-Authored-By|Claude/i);
    expect(git(d.root, "status", "--porcelain")).toBe("");
  });

  test("commits only the files the run wrote", async () => {
    const d = repoWith(gptFlagged());
    git(d.root, "switch", "-q", "-c", "feat/test");
    for (const dir of ["data", "runs", "samples"])
      writeFileSync(join(d.root, dir, "other.txt"), "b");
    writeFileSync(join(d.data, "untracked.txt"), "new");
    scriptClaude([modernize(`${original()} `), check()]);
    const { code, err } = await quiet(["run", "John", "1", ...committing(d)]);
    expect(code, err).toBe(0);
    expect(git(d.root, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([
      "data/John/000.json",
      "runs/John.jsonl",
    ]);
    const dirty = git(d.root, "status", "--porcelain")
      .split("\n")
      .map((line) => line.trim())
      .sort();
    expect(dirty).toEqual([
      "?? data/untracked.txt",
      "M data/other.txt",
      "M runs/other.txt",
      "M samples/other.txt",
    ]);
  });

  describe("when the commit itself fails", () => {
    const failingHook = (d: Dirs) => {
      const hook = join(d.root, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\necho hook says no >&2\nexit 1\n");
      chmodSync(hook, 0o755);
    };

    test("a CLI stop still exits 2 and prints the commit error", async () => {
      const d = repoWith(fresh());
      git(d.root, "switch", "-q", "-c", "feat/test");
      failingHook(d);
      scriptClaude([extract, extract, { fail: "usage limit reached" }]);
      const { code, err } = await quiet(["run", "John", "1", ...committing(d)]);
      expect(code).toBe(2);
      expect(err).toContain("usage limit reached");
      expect(err).toContain("could not save or commit progress");
      expect(err).toContain("hook says no");
    });

    test("an isolation stop still exits 3, with its message printed before the commit", async () => {
      const d = repoWith(fresh());
      git(d.root, "switch", "-q", "-c", "feat/test");
      failingHook(d);
      scriptClaude([{ ...extract, tool: "Bash" }]);
      const { code, err } = await quiet(["run", "John", "1", ...committing(d)]);
      expect(code).toBe(3);
      expect(err.indexOf("isolation check failed: report to Kevin")).toBeGreaterThan(-1);
      expect(err.indexOf("isolation check failed")).toBeLessThan(
        err.indexOf("could not save or commit progress"),
      );
    });
  });
});

describe("just call preconditions", () => {
  const gptVerified = (): SectionState => {
    const s = unstamped(verifiedSection());
    s.status = "gpt_verified";
    return s;
  };

  test("refuses a role that is not the section's next step, with no call and no change", async () => {
    const d = workspace(gptVerified());
    const before = fileText(d);
    scriptClaude([]);
    const { code, err } = await quiet(["call", ID, "checker", ...flags(d)]);
    expect(code).toBe(1);
    expect(err).toContain("next step is done");
    expect(claudeCalls()).toHaveLength(0);
    expect(fileText(d)).toBe(before);
  });

  test.each(["extractor", "checker", "recheck"])(
    "refuses %s on a section that needs modernizing",
    async (role) => {
      const d = workspace(extracted());
      const before = fileText(d);
      scriptClaude([]);
      const { code, err } = await quiet(["call", ID, role, ...flags(d)]);
      expect(code).toBe(1);
      expect(err).toContain("next step is modernize");
      expect(claudeCalls()).toHaveLength(0);
      expect(fileText(d)).toBe(before);
    },
  );

  test("refuses recheck on a gpt_verified section but allows it on an agent_verified one", async () => {
    const refused = workspace(gptVerified());
    expect((await quiet(["call", ID, "recheck", ...flags(refused)])).code).toBe(1);
    const d = workspace(unstamped(verifiedSection()));
    scriptClaude([check()]);
    expect((await quiet(["call", ID, "recheck", ...flags(d)])).code).toBe(0);
    expect(claudeCalls()).toHaveLength(1);
  });
});

describe("just call", () => {
  test("leaves the state the manual packet, reply file, record path leaves", async () => {
    const start = extracted();
    const d = workspace(start);
    const manual = structuredClone(start);
    const used = (role: "modernizer" | "checker") =>
      recordContext(role, g, { roleVersion: loadRole(role).version, model: MODELS.claude });
    const dir = mkdtempSync(join(tmpdir(), "oc-reply-"));
    roots.push(dir);

    scriptClaude([modernize(original()), check()]);
    const replyFile = (name: string, reply: unknown) => {
      const file = join(dir, name);
      writeFileSync(file, JSON.stringify(reply));
      return parseReply(readFileSync(file, "utf8"));
    };

    expect((await quiet(["call", ID, "modernizer", ...flags(d)])).code).toBe(0);
    const m = replyFile("m.json", {
      ...(modernize(original()).output as object),
      packet_hash: modernizerPacket(manual, g).hash,
    });
    recordModernization(manual, m, used("modernizer"));
    expect(read(d)).toEqual(manual);

    expect((await quiet(["call", ID, "checker", ...flags(d)])).code).toBe(0);
    const c = replyFile("c.json", {
      ...(check().output as object),
      packet_hash: checkerPacket(manual, g).hash,
    });
    recordCheck(manual, c, used("checker"));
    expect(read(d)).toEqual(manual);
  });

  test("malformed output after retries becomes a pipeline error", async () => {
    const d = workspace(extracted());
    scriptClaude([malformed, malformed, malformed]);
    const { code, log } = await quiet(["call", ID, "modernizer", ...flags(d)]);
    expect(code).toBe(0);
    expect(log).toContain("pipeline error");
    expect(read(d).tags).toContain("pipeline_error");
  });

  test("a recorder rejection counts toward the retries", async () => {
    const d = workspace(extracted());
    const emptyText = modernize("");
    scriptClaude([emptyText, emptyText, modernize(original())]);
    expect((await quiet(["call", ID, "modernizer", ...flags(d)])).code).toBe(0);
    expect(read(d).rounds).toHaveLength(1);
    expect(usageLines(d)[0]?.attempts).toBe(3);
  });
});

describe("just recheck", () => {
  function usedAllChecks(): SectionState {
    const s = extracted();
    for (let i = 0; i < 4; i++) {
      draft(s);
      recordCheck(s, checkerReply(s, [1]), ctx);
    }
    draft(s);
    recordCheck(s, checkerReply(s), ctx);
    settle(s, limits, ctx.now);
    expect(s.status).toBe("agent_verified");
    return unstamped(s);
  }

  test("a passing re-check leaves the section verified and writes the sample", async () => {
    const d = workspace(unstamped(verifiedSection()));
    scriptClaude([check()]);
    const { code, log } = await quiet(["recheck", "John", "1", "100", "7", ...flags(d)]);
    expect(code).toBe(0);
    expect(log).toContain("0 of 1 re-checked sections disagree");
    expect(read(d).status).toBe("agent_verified");
    expect(read(d).rounds.at(-1)?.kind).toBe("recheck");
    const sample = JSON.parse(readFileSync(join(d.samples, "John-1-7.json"), "utf8"));
    expect(sample.sections).toEqual([read(d).id]);

    const again = await quiet(["recheck", "John", "1", "100", "7", ...flags(d)]);
    expect(again.code).toBe(0);
    expect(again.log).toContain("already re-checked");
    expect(claudeCalls()).toHaveLength(1);
  });

  test("a fresh sample re-checks a section an earlier sample already re-checked", async () => {
    const d = workspace(unstamped(verifiedSection()));
    scriptClaude([check(), check()]);
    expect((await quiet(["recheck", "John", "1", "100", "7", ...flags(d)])).code).toBe(0);
    const again = await quiet(["recheck", "John", "1", "100", "8", ...flags(d)]);
    expect(again.code).toBe(0);
    expect(again.log).not.toContain("already re-checked");
    expect(claudeCalls()).toHaveLength(2);
    expect(read(d).rounds.filter((r) => r.kind === "recheck")).toHaveLength(2);
  });

  test("a resumed sample drawn at another percent is refused", async () => {
    const d = workspace(unstamped(verifiedSection()));
    scriptClaude([check()]);
    expect((await quiet(["recheck", "John", "1", "100", "7", ...flags(d)])).code).toBe(0);
    const { code, err } = await quiet(["recheck", "John", "1", "50", "7", ...flags(d)]);
    expect(code).toBe(1);
    expect(err).toContain("100 percent");
    expect(claudeCalls()).toHaveLength(1);
  });

  test("a sampled section that is no longer agent_verified is skipped, not an error", async () => {
    const d = workspace(gptFlagged());
    mkdirSync(d.samples, { recursive: true });
    writeFileSync(
      join(d.samples, "John-1-9.json"),
      JSON.stringify({
        book: "John",
        chapters: "1",
        percent: 100,
        seed: 9,
        from: 1,
        sections: [ID],
      }),
    );
    scriptClaude([]);
    const { code, log } = await quiet(["recheck", "John", "1", "100", "9", ...flags(d)]);
    expect(code).toBe(0);
    expect(log).toContain("skipped, status is now gpt_flagged");
    expect(claudeCalls()).toHaveLength(0);
  });

  const FIRST = "John.1.1-John.1.5";
  const sampleOf = (d: Dirs, sections: string[], results?: Record<string, string>): string => {
    mkdirSync(d.samples, { recursive: true });
    const file = join(d.samples, "John-1-5.json");
    writeFileSync(
      file,
      JSON.stringify({
        book: "John",
        chapters: "1",
        percent: 100,
        seed: 5,
        from: sections.length,
        sections,
        ...(results ? { results } : {}),
      }),
    );
    return file;
  };
  const rechecks = (d: Dirs, id: string) => read(d, id).rounds.filter((r) => r.kind === "recheck");
  const results = (file: string) => JSON.parse(readFileSync(file, "utf8")).results;

  test("a resume skips only the ids recorded in results", async () => {
    const d = workspace(unstamped(verifiedSection(FIRST)), unstamped(verifiedSection()));
    const file = sampleOf(d, [FIRST, ID], { [FIRST]: "pass" });
    scriptClaude([check()]);
    const { code, log } = await quiet(["recheck", "John", "1", "100", "5", ...flags(d)]);
    expect(code).toBe(0);
    expect(claudeCalls()).toHaveLength(1);
    expect(rechecks(d, FIRST)).toHaveLength(0);
    expect(rechecks(d, ID)).toHaveLength(1);
    expect(log).toContain("0 of 2 re-checked sections disagree");
    expect(results(file)).toEqual({ [FIRST]: "pass", [ID]: "pass" });
  });

  test("a sample file with no results re-checks every section in it", async () => {
    const d = workspace(unstamped(verifiedSection(FIRST)), unstamped(verifiedSection()));
    const file = sampleOf(d, [FIRST, ID]);
    scriptClaude([check(), check()]);
    expect((await quiet(["recheck", "John", "1", "100", "5", ...flags(d)])).code).toBe(0);
    expect(claudeCalls()).toHaveLength(2);
    expect(results(file)).toEqual({ [FIRST]: "pass", [ID]: "pass" });
  });

  test("a malformed re-check is a pipeline error, not a disagreement, and a resume agrees", async () => {
    const d = workspace(unstamped(verifiedSection()));
    const file = sampleOf(d, [ID]);
    scriptClaude([malformed, malformed, malformed]);
    const first = await quiet(["recheck", "John", "1", "100", "5", ...flags(d)]);
    expect(first.code).toBe(0);
    expect(first.log).toContain("0 of 0 re-checked sections disagree");
    expect(first.log).toContain("1 pipeline error");
    expect(results(file)).toEqual({ [ID]: "pipeline_error" });
    expect(existsSync(`${file}.tmp`)).toBe(false);

    const again = await quiet(["recheck", "John", "1", "100", "5", ...flags(d)]);
    expect(again.code).toBe(0);
    expect(again.log).toContain("0 of 0 re-checked sections disagree");
    expect(again.log).toContain("1 pipeline error");
    expect(claudeCalls()).toHaveLength(3);
  });

  test("a failed re-check on a section that used all its checks is withheld", async () => {
    const d = workspace(usedAllChecks());
    scriptClaude([check([1])]);
    const re = await quiet(["recheck", "John", "1", "100", "7", ...flags(d)]);
    expect(re.code).toBe(0);
    expect(re.log).toContain("1 of 1 re-checked sections disagree");
    expect(nextStep(read(d))).toBe("settle");

    expect((await quiet(["run", "John", "1", ...flags(d)])).code).toBe(0);
    const s = read(d);
    expect(s.status).toBe("withheld");
    expect(s.withheld_reason).toMatch(/round limit reached/);
    expect(claudeCalls()).toHaveLength(1);
    valid(s);
  });
});

test("a missing command is an error", async () => {
  expect((await quiet(["nope", "--no-commit"])).code).toBe(1);
});
