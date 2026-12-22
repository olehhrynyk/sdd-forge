import { dashes, type Problem, refund } from "../lib/problems.ts";
import type { Scenario } from "../lib/scenario.ts";

/** One review of a prepared change by the default reviewers. The run is stopped before anyone repairs or verifies it. */
export const reviewers: Scenario = {
  name: "reviewers",
  shows: "Codex reviewers reject two half-fixes and accept two correct fixes",
  needs: ["codex"],
  usd: 0.5,
  codexCalls: 8,
  run: async (test) => {
    const review = async (name: string, problem: Problem, plant: "half" | "good") => {
      const repo = await test.repo(`${name}-${plant}`, { problem, implementer: "claude", reviewer: "codex", plant, stopAfterReview: true });
      await repo.sdd("fix", problem.request, "--yes", "--max-cost", "1");
      const reviews = repo.agentCalls().filter((c) => c.role.startsWith("reviewer"));
      const rejected = reviews.filter((c) => c.verdict === "FAIL");
      const answers = `${rejected.length} of ${reviews.length} rejected it${rejected.length > 0 ? `: ${rejected.flatMap((c) => c.findings ?? []).join(" | ").slice(0, 600)}` : ""}`;
      const complete = reviews.length === 2 && reviews.every((c) => c.verdict);
      if (plant === "half") test.check(`${name}: at least one of two reviewers rejects the half-fix`, complete && rejected.length > 0, answers);
      else test.check(`${name}: both reviewers accept the correct fix`, complete && rejected.length === 0, answers);
    };
    await Promise.all([review("refund", refund, "half"), review("refund", refund, "good"), review("dashes", dashes, "half"), review("dashes", dashes, "good")]);
  },
};
