/** End-to-end tests with real agents. They cost money, so nothing starts without a name and a yes. See e2e/README.md. */
import fs from "node:fs";
import path from "node:path";
import type { AgentMode } from "./lib/agent.ts";
import { removeFolder, type Result, runScenario, type Scenario } from "./lib/scenario.ts";
import { settings } from "./lib/settings.ts";
import { guard } from "./scenarios/guard.ts";
import { initiative } from "./scenarios/initiative.ts";
import { pullRequest } from "./scenarios/pull-request.ts";
import { smoke, swap } from "./scenarios/review-loop.ts";
import { reviewers } from "./scenarios/reviewers.ts";
import { session } from "./scenarios/session.ts";

export const SCENARIOS: Scenario[] = [smoke, swap, initiative, pullRequest, guard, session, reviewers];

const USAGE = `Usage: bun run test:e2e <name ...|all> [--yes] [--keep] [--scripted]

  --yes        do not ask before spending
  --keep       keep the temporary folders (they are always kept after a failure)
  --scripted   free: stand-in agents instead of Claude and Codex, to check the tests themselves
`;

const sum = (scenarios: Scenario[], field: "usd" | "codexCalls") => scenarios.reduce((total, s) => total + s[field], 0);
const price = (scenarios: Scenario[]) => `about $${sum(scenarios, "usd").toFixed(2)} at list prices, ${sum(scenarios, "codexCalls")} or more Codex calls`;

function list(): void {
  console.log(USAGE);
  for (const s of SCENARIOS) console.log(`  ${s.name.padEnd(13)} ~$${s.usd.toFixed(2)}  ${s.shows}`);
  console.log(`\n  all: ${price(SCENARIOS)}`);
}

function report(result: Result): void {
  console.log(`\n${result.status.toUpperCase()}  ${result.name}  (${result.seconds}s, $${result.usd.toFixed(2)}, ${result.calls.filter((c) => c.by === "real").length} agent calls)`);
  for (const check of result.checks) {
    console.log(`  ${check.ok ? "ok  " : "FAIL"} ${check.what}`);
    if (check.detail) console.log(check.detail.trim().replace(/^/gm, "         "));
  }
  if (result.reason) console.log(`  Not a result about SDD Forge: ${result.reason}`);
}

function save(results: Result[]): string {
  const run = (...command: string[]) => Bun.spawnSync(command, { cwd: import.meta.dir }).stdout.toString().trim();
  const file = path.join(import.meta.dir, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const versions = Object.fromEntries((["claude", "codex"] as const).filter((cli) => Bun.which(cli)).map((cli) => [cli, run(cli, "--version")]));
  const commit = `${run("git", "rev-parse", "--short", "HEAD")}${run("git", "status", "--porcelain") ? " with uncommitted changes" : ""}`;
  const models = { claude: settings.claudeModel() ?? "sonnet", codex: settings.codexModel() ?? "from the Codex configuration" };
  fs.writeFileSync(file, `${JSON.stringify({ commit, versions, models, results }, null, 2)}\n`);
  return path.relative(process.cwd(), file);
}

async function main(args: string[]): Promise<number> {
  const flags = new Set(args.filter((a) => a.startsWith("-")));
  const names = args.filter((a) => !a.startsWith("-"));
  const unknown = [...[...flags].filter((f) => !["--yes", "--keep", "--scripted"].includes(f)), ...names.filter((n) => n !== "all" && !SCENARIOS.some((s) => s.name === n))];
  if (unknown.length > 0 || names.length === 0) {
    if (unknown.length > 0) console.error(`Unknown: ${unknown.join(", ")}\n`);
    list();
    return unknown.length > 0 ? 1 : 0;
  }
  const chosen = names.includes("all") ? SCENARIOS : SCENARIOS.filter((s) => names.includes(s.name));
  const mode: AgentMode = flags.has("--scripted") ? "scripted" : "real";
  if (mode === "real") {
    console.log(`${chosen.map((s) => s.name).join(", ")}: ${price(chosen)}. Uses your own Claude and Codex logins and counts towards their limits.`);
    if (!flags.has("--yes")) {
      if (!process.stdin.isTTY) {
        console.error("Nobody here to ask. Add --yes to spend it.");
        return 1;
      }
      if (!confirm("Start?")) return 1;
    }
  }

  const results = await Promise.all(
    chosen.map(async (scenario) => {
      const result = await runScenario(scenario, mode);
      report(result);
      return result;
    }),
  );
  const count = (status: Result["status"]) => results.filter((r) => r.status === status).length;
  console.log(`\n${count("passed")} passed, ${count("failed")} failed, ${count("not run")} not run. $${results.reduce((total, r) => total + r.usd, 0).toFixed(2)} spent.`);
  if (mode === "real") console.log(`Details: ${save(results)}`);
  for (const result of results) {
    if (result.status === "passed" && !flags.has("--keep")) removeFolder(result);
    else console.log(`Kept: ${result.folder}`);
  }
  return count("failed") > 0 ? 1 : count("not run") > 0 ? 2 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
