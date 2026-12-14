// Cross-field rules every section state file must satisfy, checked in CI on all of data/.
import type { SectionState } from "../types.ts";
import { isBlocking } from "./packet.ts";
import { sha256 } from "./text.ts";

export function invariantProblems(s: SectionState): string[] {
  const p: string[] = [];
  const has = s.modern_text !== null;
  if ((s.text_hash !== null) !== has) p.push("text_hash must be set exactly when modern_text is");
  if (has && s.text_hash !== sha256(s.modern_text ?? ""))
    p.push("text_hash does not match modern_text");
  const shipsText = ["agent_verified", "gpt_verified", "gpt_flagged"].includes(s.status);
  if (shipsText !== has)
    p.push(`status ${s.status} must ${shipsText ? "" : "not "}have modern_text`);
  if ((s.status === "withheld") !== (s.withheld_reason !== null)) {
    p.push("withheld_reason must be set exactly when status is withheld");
  }
  if (s.tags.includes("pipeline_error") && s.status !== "withheld") {
    p.push("a pipeline_error section must be withheld");
  }
  if (s.ideas.length && s.extractions.length < 2) p.push("an idea ledger needs both extractions");
  s.rounds.forEach((r, i) => {
    if (r.round !== i) p.push(`rounds[${i}].round is ${r.round}`);
  });
  if (s.status === "agent_verified" || s.status === "gpt_verified") {
    const last = s.rounds.at(-1);
    if (last?.check?.verdict !== "pass") p.push(`${s.status} needs a passing last round`);
    if (last && last.modern_text !== s.modern_text)
      p.push("modern_text differs from the last round");
    if (s.ideas.some((i) => i.disputed && !i.ruling)) p.push("a disputed idea has no ruling");
    if (last?.check?.flags.some((f) => f.status === "open" && isBlocking(f))) {
      p.push("a passing round has an open blocking flag");
    }
  }
  if (s.status === "gpt_verified") {
    const pass = s.gpt.find((g) => g.text_hash === s.text_hash && g.verdict === "pass");
    if (!pass) p.push("gpt_verified needs a GPT pass on the current text_hash");
    if (s.external_flags.some((f) => f.status === "open"))
      p.push("gpt_verified with an open outside flag");
  }
  return p;
}
