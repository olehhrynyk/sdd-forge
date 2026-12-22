import type { SddContext } from "../../src/types.ts";
import { discount } from "../lib/feature.ts";
import type { Output, Repo } from "../lib/repo.ts";
import type { Scenario } from "../lib/scenario.ts";

const ID = "shop-7";
const BRANCH = `sdd/${ID}`;
const STATE = `.sdd/initiatives/${ID}/context.yaml`;
const STAGES = ["explainer", "interviewer", "spec_author", "planner", "implementer", "reviewer_standards", "reviewer_spec", "verifier"];

/** Runs until a person has to approve the merge, and answers questions on the way as an unhelpful person would. */
async function runToTheEnd(repo: Repo, budget: string): Promise<Output> {
  let run = await repo.sdd("factory", "run", "--initiative", ID, "--yes", "--max-cost", budget);
  for (let i = 0; i < 3 && run.text.includes("PAUSED_FOR_ANSWERS"); i++) {
    const state = Bun.YAML.parse(repo.read(STATE)) as SddContext;
    const open = (state.discovery?.open_questions ?? []).filter((q) => q.status === "open");
    repo.writeOutside("answers.json", JSON.stringify(Object.fromEntries(open.map((q) => [q.id, "As the requirements brief says. If it does not say, choose the simplest behaviour."]))));
    await repo.sdd("factory", "answer", "--initiative", ID, "--actor", "Ann", "--answers-json", `${repo.home}/answers.json`);
    run = await repo.sdd("factory", "resume", "--initiative", ID, "--yes", "--max-cost", budget);
  }
  return run;
}

export const initiative: Scenario = {
  name: "initiative",
  shows: "a feature from a requirements brief to the merge: discovery, questions, spec, plan, code, reviews, approval",
  needs: ["claude", "codex"],
  usd: 3,
  codexCalls: 10,
  run: async (test) => {
    const repo = await test.repo("shop", { problem: discount, implementer: "claude", reviewer: "codex" });
    const before = await repo.git("rev-parse", "main");
    // As people do it: the brief is written, saved, and not committed
    repo.write({ "inputs/requirements.md": discount.brief });
    const created = await repo.sdd("initiative", "new", "--id", "SHOP-7", "--title", discount.title);
    test.check("the initiative is created", created.exitCode === 0 && repo.exists(STATE), created.text);

    const run = await runToTheEnd(repo, "6");
    const roles = new Set(repo.agentCalls().map((c) => c.role));
    if (!test.check("it runs through to the approval of the merge", run.exitCode === 0 && run.text.includes("gate_6_promote") && run.text.includes("PAUSED_AT_GATE"), run.text.slice(-2500))) return;
    test.check("every stage was worked on", STAGES.every((role) => roles.has(role)), [...roles].join(", "));

    const show = (file: string) => repo.git("show", `${BRANCH}:${file}`);
    const state = Bun.YAML.parse(await show(STATE)) as SddContext;
    const spec = await show(state.artifacts!.spec_path!);
    const requirements = new Set(spec.match(/REQ-\d+/g));
    test.check("the spec has numbered requirements, and each belongs to a finished task", requirements.size >= 3 && [...requirements].every((r) => state.tasks.some((t) => t.spec_refs?.includes(r) && t.status === "done")), [...requirements].join(", "));
    const generated = await show(`openspec/changes/${ID}/specs/${state.initiative.active_module}/spec.md`);
    test.check("the generated OpenSpec documents hold every requirement", [...requirements].every((r) => generated.includes(`### Requirement: ${r}`)), generated.slice(0, 1500));
    test.check("the plan is not bigger than the feature", state.tasks.length <= 3, state.tasks.map((t) => `${t.id} ${t.title}`).join("\n"));
    test.check("no question is left open, and the decisions are recorded", !state.discovery?.open_questions?.some((q) => q.status === "open") && state.decisions.length > 0, JSON.stringify(state.decisions));
    test.check("nothing reaches the main branch before approval", (await repo.git("rev-parse", "main")) === before && (await repo.git("branch", "--show-current")) === "main");

    const merge = await repo.sdd("factory", "resume", "--initiative", ID, "--approve", "gate_6_promote", "--actor", "Ann", "--yes");
    if (!test.check("approval merges it", merge.exitCode === 0 && (await repo.git("rev-parse", "main")) !== before, merge.text.slice(-2000))) return;
    test.check("the merged code follows every rule of the brief", await repo.behavesAs(discount.want), await repo.probe());
    test.check("the tests pass", await repo.testsPass());
    test.check("the new tests notice the old code", await repo.testFailsOnOldCode());
    const outside = (await repo.git("diff", "--name-only", before, "main")).split("\n").filter((f) => !/^(src|tests|\.sdd|openspec|docs|inputs)\//.test(f));
    test.check("nothing outside the code, its tests and the documents changed", outside.length === 0, outside.join(", "));
    // What our guide recommends for CI, on the branch of the pull request and on the main branch
    for (const branch of [BRANCH, "main"]) {
      await repo.git("switch", "-q", branch);
      const compiled = await repo.sdd("compile", "--check");
      test.check(`the generated files are up to date on ${branch}`, compiled.exitCode === 0, compiled.text.slice(-1200));
    }
    const listed = await repo.sdd("initiative", "list");
    test.check("the initiative is finished", /shop-7 .*stage=done/.test(listed.text), listed.text);
    test.check("the user's uncommitted files are untouched", repo.userFileUntouched() && repo.read("inputs/requirements.md") === discount.brief);
    const left = (await repo.git("status", "--porcelain")).split("\n").filter((l) => !/ (notes\.txt|inputs\/requirements\.md)$/.test(l));
    test.check("nothing else is left to commit", left.length === 0, left.join("\n"));
  },
};
