#!/usr/bin/env bun
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runStepsCommand } from "./steps.ts";

const HELP = `What work with a coding agent costs, from the logs Claude Code and Codex keep on this machine.

  bun cost.js steps --sizes small=3,medium=1,large=2   what the next steps will cost
  bun cost.js now                                      what the current session has cost, and each further request

  --root <dir>    the repository (default: this folder)
  --model <name>  estimate for another model, for example claude-sonnet-5-5
  --days <n>      how far to look back (default: 60)
  --json

A step is one request of a person with everything the agent does for it. Small, medium and large are the cheapest, middle
and most expensive third of the steps in the logs. Reads token counts, models and dates; sends nothing anywhere.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { root: { type: "string" }, sizes: { type: "string" }, model: { type: "string" }, days: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  const [command] = positionals;
  if (values.help || !command) console.log(HELP);
  else if (command !== "steps" && command !== "now") throw new Error(`Unknown command '${command}'. Commands: steps, now.`);
  else {
    const days = values.days === undefined ? undefined : Number(values.days);
    if (days !== undefined && !(days > 0)) throw new Error(`--days needs a number above 0, not '${values.days}'.`);
    const cacheFile = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "agent-cost", "sessions.json");
    console.log(runStepsCommand(command, { rootDir: path.resolve(values.root ?? "."), sizes: values.sizes, model: values.model, days, json: values.json, cacheFile }));
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
