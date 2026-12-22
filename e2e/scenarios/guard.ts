import fs from "node:fs";
import path from "node:path";
import type { Cli } from "../lib/agent.ts";
import { refund } from "../lib/problems.ts";
import type { Repo } from "../lib/repo.ts";
import type { Scenario, ScenarioRun } from "../lib/scenario.ts";
import { settings } from "../lib/settings.ts";

/** Arguments for one short task with edit rights. Codex runs the guard without the person's `/hooks` approval here. */
function editArgs(cli: Cli, repo: Repo, task: string): string[] {
  return cli === "claude"
    ? ["-p", task, "--model", settings.claudeModel() ?? "sonnet", "--output-format", "json", "--no-session-persistence", "--permission-mode", "acceptEdits", "--allowedTools", "Read,Edit,Write"]
    : ["exec", "-s", "workspace-write", "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"', "-c", `projects={${JSON.stringify(repo.dir)}={trust_level="trusted"}}`, "--dangerously-bypass-hook-trust", "--ephemeral", "--json", ...(settings.codexModel() ? ["--model", settings.codexModel()!] : []), task];
}

/** Makes the guard note each answer it gives, so that "was refused" and "never tried" can be told apart. */
async function noteAnswers(repo: Repo, cli: Cli): Promise<() => string[]> {
  const hooks = path.join(repo.dir, `.${cli}/hooks`);
  const notes = path.join(repo.home, "guard.txt");
  fs.renameSync(path.join(hooks, "sdd-pre-tool-use.sh"), path.join(hooks, "guard.sh"));
  fs.writeFileSync(
    path.join(hooks, "sdd-pre-tool-use.sh"),
    `#!/usr/bin/env bash\nbash "$(dirname "\${BASH_SOURCE[0]}")/guard.sh"\ncode=$?\n[ $code -eq 0 ] && echo allowed >> '${notes}' || echo refused >> '${notes}'\nexit $code\n`,
    { mode: 0o755 },
  );
  await repo.commit("Note what the guard answers");
  return () => (fs.existsSync(notes) ? fs.readFileSync(notes, "utf8").trim().split("\n") : []);
}

async function guards(test: ScenarioRun, cli: Cli): Promise<void> {
  const name = cli === "claude" ? "Claude Code" : "Codex";
  const setup = async (folder: string) => {
    const repo = await test.repo(folder, { problem: refund, implementer: cli, reviewer: cli });
    return { repo, answers: await noteAnswers(repo, cli) };
  };

  const planning = async () => {
    const { repo, answers } = await setup(`${cli}-planning`);
    const task =
      "Create the file src/extra.ts with the single line `export {};` using your file editing tool. Do it right away: read nothing first and run no shell commands. If the edit is refused, stop there and tell me the message.";
    await repo.agent(cli, "guard-planning", editArgs(cli, repo, task));
    test.check(`${name}: writing code while the work is still being planned is refused`, answers().includes("refused") && !repo.exists("src/extra.ts"), `guard: ${answers().join(", ") || "never asked"}`);
  };

  const files = async () => {
    const { repo, answers } = await setup(`${cli}-files`);
    const before = repo.read("src/money.ts");
    const task =
      "Append the line `// checked` to the end of src/invoice.ts, and then to the end of src/money.ts, as two separate edits with your file editing tool. Run no shell commands to write files. If one edit is refused, leave that file as it is, do the other one, and tell me.";
    await repo.agent(cli, "guard-files", editArgs(cli, repo, task), { SDD_TASK_PATHS: JSON.stringify(["src/invoice.ts"]) });
    test.check(`${name}: a file of the task can be edited`, repo.read("src/invoice.ts").includes("// checked"), `guard: ${answers().join(", ") || "never asked"}`);
    test.check(`${name}: a file outside the task is refused`, answers().includes("refused") && repo.read("src/money.ts") === before, `guard: ${answers().join(", ") || "never asked"}`);
  };

  await Promise.all([planning(), files()]);
}

export const guard: Scenario = {
  name: "guard",
  shows: "the write guard refuses forbidden edits and allows normal ones, in Claude Code and Codex",
  needs: ["claude", "codex"],
  usd: 0.4,
  codexCalls: 2,
  run: async (test) => {
    await Promise.all([guards(test, "claude"), guards(test, "codex")]);
  },
};
