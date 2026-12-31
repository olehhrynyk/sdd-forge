#!/usr/bin/env bun
/** `sdd observe` as a script of its own, for repositories without anything else of ours. */
import { parseArgs } from "node:util";
import { runObserve, runObserveHook, setObserveProgram } from "./observe.ts";

const [, , action] = process.argv;
setObserveProgram({ name: "agent-observe", command: (args) => `bun observe.js ${args}` });
if (action === "hook") await runObserveHook({ cwd: process.cwd() });

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { path: { type: "string" }, source: { type: "string" }, help: { type: "boolean", short: "h" } } });
  console.log(runObserve(values.help ? [] : positionals, { cwd: process.cwd(), path: values.path, source: values.source }));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
