import { refund } from "../lib/problems.ts";
import type { Scenario } from "../lib/scenario.ts";
import { settings } from "../lib/settings.ts";

export const session: Scenario = {
  name: "session",
  shows: "`/sdd-fix` inside a Claude Code session: opens the record, fixes, closes it",
  needs: ["claude"],
  usd: 0.15,
  codexCalls: 0,
  run: async (test) => {
    const repo = await test.repo("session", { problem: refund, implementer: "claude", reviewer: "claude" });
    const before = await repo.git("rev-parse", "HEAD");
    await repo.agent("claude", "session", [
      "-p", `/sdd-fix ${refund.request}`, "--model", settings.claudeModel() ?? "sonnet", "--output-format", "json", "--no-session-persistence",
      "--permission-mode", "acceptEdits", "--allowedTools", "Read,Edit,Write,Glob,Grep,Skill,Bash(sdd:*),Bash(bun:*),Bash(git status:*),Bash(git diff:*)",
    ]);
    test.check("the bug is fixed, also for amounts nobody mentioned", await repo.behavesAs(refund.want));
    test.check("the tests pass", await repo.testsPass());
    test.check("the new test notices the old bug", await repo.testFailsOnOldCode());
    const record = ".sdd/initiatives/data-42/context.yaml";
    const stage = repo.exists(record) ? (Bun.YAML.parse(repo.read(record)) as any).stage.current : "no record";
    test.check("the record was opened and closed", stage === "done", stage);
    test.check("nothing was committed without being asked", (await repo.git("rev-parse", "HEAD")) === before);
    test.check("the user's uncommitted file is untouched", repo.userFileUntouched());
  },
};
