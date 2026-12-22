import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMode, Call, Cli } from "./agent.ts";
import { Repo, type RepoOptions } from "./repo.ts";

export interface Scenario {
  name: string;
  /** One line for the list. */
  shows: string;
  needs: Cli[];
  /** Measured once at list prices; a guide, not a limit. */
  usd: number;
  codexCalls: number;
  /** Something else a live run needs: says what is missing, or nothing. */
  unready?: () => string | undefined;
  run(test: ScenarioRun): Promise<void>;
}

export interface Check {
  what: string;
  ok: boolean;
  detail?: string;
}

export interface Result {
  name: string;
  /** `not run`: an agent was missing or its plan was used up, which says nothing about SDD Forge. */
  status: "passed" | "failed" | "not run";
  reason?: string;
  checks: Check[];
  calls: Call[];
  usd: number;
  seconds: number;
  folder: string;
}

export class ScenarioRun {
  readonly checks: Check[] = [];
  readonly repos: Repo[] = [];

  constructor(
    readonly mode: AgentMode,
    readonly folder: string,
  ) {}

  async repo(name: string, options: Omit<RepoOptions, "mode">): Promise<Repo> {
    const repo = await Repo.create(path.join(this.folder, name), { ...options, mode: this.mode });
    this.repos.push(repo);
    return repo;
  }

  check(what: string, ok: boolean, detail?: string): boolean {
    this.checks.push({ what, ok, ...(ok || !detail ? {} : { detail }) });
    return ok;
  }
}

export async function runScenario(scenario: Scenario, mode: AgentMode): Promise<Result> {
  const start = Date.now();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), `sdd-e2e-${scenario.name}-`));
  const run = new ScenarioRun(mode, folder);
  const missing = mode === "real" ? scenario.needs.filter((cli) => !Bun.which(cli, { PATH: process.env.PATH })) : [];
  const unready = missing.length > 0 ? `Not installed: ${missing.join(", ")}` : mode === "real" ? scenario.unready?.() : undefined;
  if (!unready) {
    try {
      await scenario.run(run);
    } catch (error) {
      run.check("finished without an error", false, error instanceof Error ? error.message : String(error));
    }
  }
  const calls = run.repos.flatMap((repo) => repo.agentCalls());
  const reason = unready ?? calls.find((c) => c.unavailable)?.unavailable;
  return {
    name: scenario.name,
    status: reason ? "not run" : run.checks.length > 0 && run.checks.every((c) => c.ok) ? "passed" : "failed",
    reason,
    checks: run.checks,
    calls,
    usd: calls.reduce((sum, c) => sum + c.usd, 0),
    seconds: Math.round((Date.now() - start) / 1000),
    folder,
  };
}

/** Only removes what `runScenario` made. */
export function removeFolder(result: Result): void {
  fs.rmSync(result.folder, { recursive: true, force: true });
}
