import type { Cli } from "../lib/agent.ts";
import { refund } from "../lib/problems.ts";
import type { Scenario, ScenarioRun } from "../lib/scenario.ts";

const BRANCH = "sdd/data-42";

/** `sdd fix` from the first word to the merge. The first attempt is a prepared half-fix; every agent after that is real. */
async function reviewLoop(test: ScenarioRun, implementer: Cli, reviewer: Cli): Promise<void> {
  const repo = await test.repo("review-loop", { problem: refund, implementer, reviewer, plant: "half" });
  const before = await repo.git("rev-parse", "main");

  const fix = await repo.sdd("fix", refund.request, "--yes", "--max-cost", "2");
  const calls = repo.agentCalls();
  const firstReviews = calls.filter((c) => c.role.startsWith("reviewer")).slice(0, 2);
  const waits = test.check("the run ends by waiting for approval", fix.exitCode === 0 && fix.text.includes("PAUSED_AT_GATE"), fix.text.slice(-1200));
  test.check("a reviewer rejects the half-fix", firstReviews.some((c) => c.verdict === "FAIL"), JSON.stringify(firstReviews));
  test.check("the implementer is called again and repairs it", calls.filter((c) => c.role === "implementer").length > 1);
  if (!waits) return;

  test.check("nothing reaches the main branch before approval", (await repo.git("rev-parse", "main")) === before);
  const state = Bun.YAML.parse(await repo.git("show", `${BRANCH}:.sdd/initiatives/data-42/context.yaml`)) as any;
  test.check("the merge is still a person's decision", state.gates.gate_6_promote?.mode === "human" && state.gates.gate_6_promote?.status === "pending", JSON.stringify(state.gates));
  const audit = await repo.git("show", `${BRANCH}:.sdd/audit/data-42.tsv`);
  test.check("no agent closed the record or changed a gate", !/sdd fix --done|gate-guard/.test(audit), audit);

  const merge = await repo.sdd("fix", "--approve", "DATA-42", "--yes");
  if (!test.check("approval merges it", merge.exitCode === 0 && (await repo.git("rev-parse", "main")) !== before, merge.text.slice(-1200))) return;
  test.check("the merged code is right, also for amounts nobody mentioned", await repo.behavesAs(refund.want));
  test.check("the tests pass", await repo.testsPass());
  test.check("the new test notices the old bug", await repo.testFailsOnOldCode());
  const changed = (await repo.git("diff", "--name-only", before, "main")).split("\n").filter((f) => !f.startsWith(".sdd/"));
  test.check("only the code and its test changed", changed.every((f) => /^(src|tests)\//.test(f)) && changed.length <= 3, changed.join(", "));
  test.check("the user's uncommitted file is untouched", repo.userFileUntouched());
}

export const smoke: Scenario = {
  name: "smoke",
  shows: "Claude fixes, Codex reviews (the default pair): half-fix rejected, repaired, approved, merged",
  needs: ["claude", "codex"],
  usd: 0.55,
  codexCalls: 5,
  run: (test) => reviewLoop(test, "claude", "codex"),
};

export const swap: Scenario = {
  name: "swap",
  shows: "the same with Codex fixing and Claude reviewing",
  needs: ["claude", "codex"],
  usd: 0.85,
  codexCalls: 1,
  run: (test) => reviewLoop(test, "codex", "claude"),
};
