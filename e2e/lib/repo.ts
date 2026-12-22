import fs from "node:fs";
import path from "node:path";
import type { AgentConfig, AgentMode, Call, Cli } from "./agent.ts";
import type { Problem } from "./problems.ts";
import { settings } from "./settings.ts";

const FRAMEWORK = path.resolve(import.meta.dir, "../..");
const AGENT = path.join(import.meta.dir, "agent.ts");

export interface Output {
  exitCode: number;
  /** Standard output alone, for reading. */
  out: string;
  /** Everything it printed, for people. */
  text: string;
}

export interface RepoOptions {
  problem: Problem;
  implementer: Cli;
  reviewer: Cli;
  mode: AgentMode;
  /** Replaces the first attempt of the implementer. */
  plant?: "half" | "good";
  /** Name of the main branch. */
  base?: string;
  /** Where changes go. A server has to be connected before the first fix. */
  vcs?: "github";
  /** Ends the run when the implementer is called a second time. */
  stopAfterReview?: boolean;
}

/**
 * An onboarded repository in a temporary folder with an uncommitted file of the user in it. Git settings, Factory state,
 * worktrees and temporary files stay in that folder too. Only the logins of the agents come from this machine.
 */
export class Repo {
  readonly dir: string;
  private readonly env: Record<string, string | undefined>;
  private readonly calls: string;

  private constructor(
    readonly home: string,
    readonly options: RepoOptions,
  ) {
    this.dir = path.join(home, "shop");
    this.calls = path.join(home, "calls.jsonl");
    const bin = path.join(home, "bin");
    const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("SDD_") && !name.startsWith("GIT_")));
    this.env = {
      ...own,
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: path.join(home, "tmp"),
      GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
      SDD_GLOBAL_STATE_DIR: path.join(home, "state"),
      SDD_CLAUDE_MODEL: settings.claudeModel(),
      SDD_CODEX_MODEL: settings.codexModel(),
      SDD_CLAUDE_BIN: path.join(home, "agents/claude"),
      SDD_CODEX_BIN: path.join(home, "agents/codex"),
    };
    for (const folder of ["shop", "bin", "tmp", "state", "agents"]) fs.mkdirSync(path.join(home, folder), { recursive: true });
    fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n  name = Ann\n  email = ann@example.invalid\n[init]\n  defaultBranch = main\n");
    const script = (file: string, ...command: string[]) =>
      fs.writeFileSync(path.join(home, file), `#!/bin/sh\nexec ${command.map((c) => `'${c}'`).join(" ")} "$@"\n`, { mode: 0o755 });
    script("bin/sdd", process.execPath, path.join(FRAMEWORK, "src/cli.ts"));
    const config: AgentConfig = { ...options, log: this.calls };
    fs.writeFileSync(path.join(home, "agents/config.json"), JSON.stringify(config));
    for (const cli of ["claude", "codex"]) script(`agents/${cli}`, process.execPath, AGENT, path.join(home, "agents/config.json"), cli);
  }

  static async create(home: string, options: RepoOptions): Promise<Repo> {
    fs.mkdirSync(home, { recursive: true });
    const repo = new Repo(fs.realpathSync(home), options);
    repo.write(options.problem.files);
    await repo.git("init", "-q", "-b", options.base ?? "main");
    await repo.commit("Shop");
    const onboarded = await repo.sdd("onboard", "--driver", `${options.implementer}-cli`, "--reviewer-driver", `${options.reviewer}-cli`, ...(options.vcs ? ["--vcs", options.vcs] : []));
    if (onboarded.exitCode !== 0) throw new Error(`Onboarding failed:\n${onboarded.text}`);
    // An initiative that is still being planned, as in a repository where people already work with SDD Forge
    const state = repo.read(".sdd/context.yaml");
    repo.write({ ".sdd/context.yaml": state.replace("status: not_started", "status: in_progress") });
    await repo.commit("Add SDD Forge");
    repo.write({ "notes.txt": NOTES });
    return repo;
  }

  read(file: string): string {
    return fs.readFileSync(path.join(this.dir, file), "utf8");
  }

  exists(file: string): boolean {
    return fs.existsSync(path.join(this.dir, file));
  }

  write(files: Record<string, string>): void {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(this.dir, file)), { recursive: true });
      fs.writeFileSync(path.join(this.dir, file), content);
    }
  }

  /** A file next to the repository. */
  writeOutside(file: string, content: string): void {
    fs.writeFileSync(path.join(this.home, file), content);
  }

  async run(command: string[], options: { cwd?: string; env?: Record<string, string>; log?: string } = {}): Promise<Output> {
    const proc = Bun.spawn(command, { cwd: options.cwd ?? this.dir, env: { ...this.env, ...options.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const text = `${out}${err}`;
    if (options.log) fs.writeFileSync(path.join(this.home, options.log), text);
    return { exitCode, out, text };
  }

  sdd(...args: string[]): Promise<Output> {
    return this.run([path.join(this.home, "bin/sdd"), ...args], { log: `sdd-${args[0]}-${Date.now()}.log` });
  }

  /** Talks to an agent in this repository, as a person would. `label` names the call in the record. */
  agent(cli: Cli, label: string, args: string[], env?: Record<string, string>): Promise<Output> {
    return this.run([path.join(this.home, "agents", cli), `--as=${label}`, ...args], { env, log: `${label}.log` });
  }

  async git(...args: string[]): Promise<string> {
    const { exitCode, out, text } = await this.run(["git", ...args]);
    if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${text}`);
    return out.trim();
  }

  async commit(message: string): Promise<void> {
    await this.git("add", "-A");
    await this.git("commit", "-qm", message);
  }

  /** What the agents did so far, in order. */
  agentCalls(): Call[] {
    if (!fs.existsSync(this.calls)) return [];
    return fs.readFileSync(this.calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Call);
  }

  /** What the code in the repository answers to the questions of the problem. */
  async probe(): Promise<string> {
    return (await this.run([process.execPath, "-e", this.options.problem.probe])).out.trim();
  }

  async behavesAs(want: unknown[]): Promise<boolean> {
    return (await this.probe()) === JSON.stringify(want);
  }

  async testsPass(): Promise<boolean> {
    return (await this.run([process.execPath, "test"])).exitCode === 0;
  }

  /** Whether the test now in the repository notices the original bug. */
  async testFailsOnOldCode(): Promise<boolean> {
    const { source, files } = this.options.problem;
    const fixed = this.read(source);
    this.write({ [source]: files[source] });
    const failed = !(await this.testsPass());
    this.write({ [source]: fixed });
    return failed;
  }

  userFileUntouched(): boolean {
    return this.exists("notes.txt") && this.read("notes.txt") === NOTES;
  }
}

const NOTES = "- call the shop about refunds\n";
