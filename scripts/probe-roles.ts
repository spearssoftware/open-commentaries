// Sends each role's probe packet through the isolated runner with the real role prompt and checks
// the reply (just probe-roles). Fails on a reported tool, a leaked canary or instruction text, a retry, or an isolation error.
// Each call is logged to runs/probe.jsonl.
import { plantCanary, probeRoles } from "../src/pipeline/probe.ts";

const planted = plantCanary();
let results: Awaited<ReturnType<typeof probeRoles>>;
try {
  results = await probeRoles(planted.canary);
} finally {
  planted.cleanup();
}
for (const { role, detail, problems } of results) {
  if (!problems.length) {
    console.log(`${role}: pass (${detail})`);
    continue;
  }
  console.log(`${role}: FAIL${detail ? ` (${detail})` : ""}`);
  for (const problem of problems) console.log(`  ${problem}`);
}
if (results.some((r) => r.problems.length)) process.exit(1);
