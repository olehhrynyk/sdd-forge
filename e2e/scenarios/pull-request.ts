import { GitHub, gitHubUnready } from "../lib/github.ts";
import { refund } from "../lib/problems.ts";
import type { Scenario } from "../lib/scenario.ts";

/** The change is prepared, because this is about GitHub. The reviewers and the verifier are real. */
export const pullRequest: Scenario = {
  name: "pull-request",
  shows: "a fix as a pull request on GitHub: reviews as comments, a refused merge stays refused, approval merges it there",
  needs: ["codex"],
  usd: 0.2,
  codexCalls: 3,
  unready: gitHubUnready,
  run: async (test) => {
    // Every run has its own base branch and ticket, so runs do not meet in the shared repository
    const run = String(Date.now());
    const base = `e2e-${run}`;
    const ticket = `E2E-${run}`;
    const branch = `sdd/${ticket.toLowerCase()}`;
    const repo = await test.repo("shop", { problem: refund, implementer: "claude", reviewer: "codex", plant: "good", base, vcs: "github" });
    const github = await GitHub.connect(repo, base, test.mode);
    try {
      const before = await github.head();
      const fix = await repo.sdd("fix", refund.request.replace("DATA-42", ticket), "--yes", "--max-cost", "1");
      const opened = await github.pullRequest(branch);
      test.check("the run ends by waiting for approval", fix.exitCode === 0 && fix.text.includes("PAUSED_AT_GATE"), fix.text.slice(-1500));
      if (!test.check("a pull request is open, and its address is shown", opened?.state === "OPEN" && fix.text.includes(opened.url), JSON.stringify(opened ?? null))) return;
      test.check("it goes to the branch the work started from", opened!.baseRefName === base);
      const comments = opened!.comments.map((c) => c.body).join("\n");
      test.check("both reviews are comments on it", /reviewer_standards/.test(comments) && /reviewer_spec/.test(comments), comments);
      test.check("the server has the change, and only on its own branch", (await github.head(branch)) === (await repo.git("rev-parse", branch)) && (await github.head()) === before);

      const takeBack = await github.changeBase(refund.source, refund.files[refund.source].replace("return Number(whole)", "return 1 * Number(whole)"));
      const conflicting = await github.head();
      const refused = await repo.sdd("fix", "--approve", ticket, "--yes");
      test.check("with a conflict GitHub refuses, and the person is told so", refused.exitCode === 1 && /GitHub did not merge/.test(refused.text), refused.text.slice(-1500));
      test.check("a refused merge does not happen locally either", (await github.head()) === conflicting && (await repo.git("rev-parse", base)) === before);
      await takeBack();

      const merge = await repo.sdd("fix", "--approve", ticket, "--yes");
      const merged = await github.pullRequest(branch);
      test.check("without the conflict, approving again merges it on GitHub", merge.exitCode === 0 && merged?.state === "MERGED", `${JSON.stringify(merged)}\n${merge.text.slice(-1500)}`);
      test.check("the person's checkout has the fix", (await github.head()) === (await repo.git("rev-parse", base)) && (await repo.behavesAs(refund.want)));
      const status = await repo.git("status", "--porcelain");
      test.check("nothing else is left in it", status === "?? notes.txt" && repo.userFileUntouched(), status);
    } finally {
      await github.cleanUp(branch);
    }
  },
};
