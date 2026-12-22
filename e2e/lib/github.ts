import fs from "node:fs";
import path from "node:path";
import type { AgentMode } from "./agent.ts";
import type { Repo } from "./repo.ts";
import { settings } from "./settings.ts";

const gh = (...args: string[]) => {
  const proc = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: proc.exitCode === 0, out: proc.stdout.toString().trim() };
};

/** The private repository on GitHub that every run shares. */
const sharedRepository = () => settings.githubRepo() ?? `${gh("api", "user", "--jq", ".login").out}/sdd-forge-e2e`;

/** Why the live scenario cannot run, or undefined. It never creates a repository itself, and refuses a public one. */
export function gitHubUnready(): string | undefined {
  if (!Bun.which("gh")) return "gh is not installed";
  if (!gh("auth", "status").ok) return "gh is not logged in";
  const name = sharedRepository();
  const view = gh("repo", "view", name, "--json", "visibility", "--jq", ".visibility");
  if (!view.ok) return `No repository '${name}'. Create it once: gh repo create ${name} --private --add-readme`;
  return view.out === "PRIVATE" ? undefined : `'${name}' is not private`;
}

export interface PullRequest {
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  baseRefName: string;
  comments: Array<{ body: string }>;
}

/** The server side of a repository: the real GitHub, or a simulated one next to the test repository. */
export class GitHub {
  private constructor(
    private readonly repo: Repo,
    private readonly base: string,
  ) {}

  static async connect(repo: Repo, base: string, mode: AgentMode): Promise<GitHub> {
    let url: string;
    if (mode === "real") {
      url = `https://github.com/${sharedRepository()}.git`;
      // Git asks gh for the login, so none is written down
      fs.appendFileSync(path.join(repo.home, "gitconfig"), `[credential "https://github.com"]\n  helper =\n  helper = !gh auth git-credential\n`);
    } else {
      url = path.join(repo.home, "github.git");
      await repo.git("init", "-q", "--bare", url);
      fs.writeFileSync(path.join(repo.home, "bin/gh"), `#!/bin/sh\nexec '${process.execPath}' '${path.join(import.meta.dir, "fake-gh.ts")}' "$@"\n`, { mode: 0o755 });
    }
    await repo.git("remote", "add", "origin", url);
    await repo.git("push", "-q", "origin", base);
    return new GitHub(repo, base);
  }

  async pullRequest(branch: string): Promise<PullRequest | undefined> {
    const { exitCode, out } = await this.repo.run(["gh", "pr", "view", branch, "--json", "url,state,baseRefName,comments"]);
    return exitCode === 0 ? (JSON.parse(out) as PullRequest) : undefined;
  }

  /** The commit a branch points to on the server. */
  async head(branch = this.base): Promise<string> {
    return (await this.repo.git("ls-remote", "origin", `refs/heads/${branch}`)).split("\t")[0];
  }

  /** Someone else changes a file on the base branch. Returns how to take it back. */
  async changeBase(file: string, content: string): Promise<() => Promise<void>> {
    const before = await this.head();
    const other = path.join(this.repo.home, "someone-else");
    await this.repo.git("clone", "-q", "--branch", this.base, await this.repo.git("remote", "get-url", "origin"), other);
    fs.writeFileSync(path.join(other, file), content);
    for (const args of [["commit", "-qam", "Someone else's change"], ["push", "-q", "origin", this.base]]) await this.repo.git("-C", other, ...args);
    return async () => void (await this.repo.git("-C", other, "push", "-q", "--force", "origin", `${before}:refs/heads/${this.base}`));
  }

  /** Leaves nothing of this run on the server but the closed or merged request. */
  async cleanUp(branch: string): Promise<void> {
    await this.repo.run(["gh", "pr", "close", branch]); // Refused, and harmless, when it is merged
    await this.repo.run(["git", "push", "-q", "origin", "--delete", branch]);
    await this.repo.run(["git", "push", "-q", "origin", "--delete", this.base]);
  }
}
