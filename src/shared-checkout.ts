import path from "node:path";
import { FRAMEWORK_ROOT, isInsideFramework } from "./framework.ts";
import { discoverProjects, readYamlFile } from "./loader.ts";
import type { LoadedProject, SddConfig } from "./types.ts";

/**
 * `governance.protect_checkout`: the main checkout is shared by the person and every agent, and a folder can only have one
 * branch. So agents work in worktrees of their own, and the base branch only changes by merging.
 *
 *   the rules       in CLAUDE.md / AGENTS.md, written by `compile`
 *   the write guard refuses an agent's edit in the shared checkout
 *   the commit hook refuses a commit on the base branch, whoever makes it
 */

/** Set by a person who wants to edit or commit there anyway, and by the Factory when it merges. */
export const ALLOW_MAIN_ENV = "SDD_ALLOW_MAIN";

const baseBranchOf = (config: SddConfig): string => config.factory?.vcs?.base_branch ?? "main";

/** Branches of a repository that only change by merging, as its projects ask for. */
export function protectedBranches(repoTop: string): string[] {
  const configs = discoverProjects(repoTop).map((p) => readYamlFile<SddConfig>(path.join(repoTop, p.relPath, ".sdd/config.yaml")));
  return [...new Set(configs.filter((c) => c.governance?.protect_checkout).map(baseBranchOf))];
}

export function renderOwnFolderRules({ config, rootDir }: Pick<LoadedProject, "config" | "rootDir">): string {
  if (!config.governance.protect_checkout) return "";
  const base = baseBranchOf(config);
  // From the product's folder: at the root of a workspace, `sdd` works on whichever product is the active one
  const sdd = isInsideFramework(rootDir) ? `bun ${path.relative(rootDir, path.join(FRAMEWORK_ROOT, "src/cli.ts")).replaceAll(path.sep, "/")}` : "sdd";
  return `
## Your Own Folder and Branch

The main checkout is shared: the person and other agents use it at the same time, and a folder can only have one branch. Reading there is fine. Before you change a file or run the pipeline, get a folder and a branch of your own. Skip this when your folder already is a worktree (\`git rev-parse --git-dir\` then contains \`/worktrees/\`), or when your prompt has a line \`Role: ... | Stage: ...\`.

1. **Make it.** Claude Code: the \`EnterWorktree\` tool, then \`git branch -m <branch>\`. Other tools: \`git worktree add -b <branch> ~/.sdd/worktrees/<name> ${base}\`, and work in that folder.
2. **Name the branch** \`${config.factory?.vcs?.branch_prefix ?? "sdd/"}<initiative id>\` when you work on an initiative, otherwise \`fix/<name>\` or \`feat/<name>\`. One task, one branch.
3. **Run the pipeline** for its results with \`${sdd} pipeline\` in the product's folder: each run gets a branch of its own and keeps them there. To test a change, run it in your own folder and leave its outputs out of your commit.
4. **Subagents** that only read share your folder. Subagents that write at the same time each need their own (\`isolation: "worktree"\`). Merge their branches into yours.
5. **Commit on your branch** when the work is done and checked. This is the person's standing request to commit, so do not wait to be asked. Then stop: the person decides what is merged into \`${base}\`. Never switch branches, stash or reset in the shared checkout.
`;
}

/** Part of the write guard (JavaScript inside a single-quoted shell string, so without single quotes). */
export const SHARED_CHECKOUT_GUARD = `
// Guard 0: agents edit in a worktree, not in the checkout everyone shares.
// The commands below always print something when they work. An empty answer got lost on the way (see src/run-command.ts)
const git = (dir, ...args) => {
  for (let attempt = 1; ; attempt++) {
    const proc = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "ignore" });
    if (proc.exitCode !== 0) return "";
    const answer = proc.stdout.toString().trim();
    if (answer || attempt === 5) return answer;
  }
};
const gitDirs = (dir) => git(dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").split("\\n");
// The Factory gives its agents a folder, a CI job or cloud session has the checkout for itself, and a person may allow it
const isAllowed = ["SDD_FACTORY_ROLE", "CI", "CLAUDE_CODE_REMOTE", "${ALLOW_MAIN_ENV}"].some((name) => process.env[name]);
const refusalInSharedCheckout = (file) => {
  if (isAllowed) return null;
  const full = path.resolve(sessionDir, file);
  let folder = path.dirname(full);
  while (!fs.existsSync(folder)) folder = path.dirname(folder);
  const [own, common] = gitDirs(folder);
  const isShared = common && own === common && common === gitDirs(root)[1] && !git(folder, "check-ignore", full);
  return isShared
    ? "This checkout is shared, so agents do not edit it: " + full + ". Get a folder and a branch of your own and edit there, see \\"Your Own Folder and Branch\\" in AGENTS.md or CLAUDE.md."
    : null;
};
`;
