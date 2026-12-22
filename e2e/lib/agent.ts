/**
 * Stands in front of `claude` and `codex`: writes down each call with its cost and passes it on to the real CLI.
 * It can replace the implementer's first attempt with a prepared one, and in the free modes it plays every agent itself.
 */
import fs from "node:fs";
import path from "node:path";
import { parseCliUsageFromJson, parseCodexEvents } from "../../src/cost-tracker.ts";
import { parseStructuredVerdict } from "../../src/factory/drivers/index.ts";
import { classifyWorkerFailure } from "../../src/factory/reliability.ts";
import type { Problem } from "./problems.ts";
import { filesOfTask, playPlanningRole, stateFile } from "./stand-ins.ts";

export type Cli = "claude" | "codex";
/** `scripted` agents do their job, `careless` ones approve everything and ignore the guard. Neither costs anything. */
export type AgentMode = "real" | "scripted" | "careless";

export interface AgentConfig {
  mode: AgentMode;
  problem: Problem;
  plant?: "half" | "good";
  stopAfterReview?: boolean;
  log: string;
}

export interface Call {
  role: string;
  cli: Cli;
  by: "real" | "prepared" | "script";
  usd: number;
  seconds: number;
  exitCode: number;
  verdict?: "PASS" | "FAIL";
  findings?: string[];
  /** Shell commands it ran. Only Codex tells. */
  commands?: string[];
  /** Why the real agent could not work, e.g. a used-up plan. Says nothing about SDD Forge. */
  unavailable?: string;
}

const STOP = "Stopped by the test after the review: ENOENT";

function apply(files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(path.resolve(file), content);
  }
}

/** Answers in the format of the real CLI. */
function answer(cli: Cli, args: string[], text: string): void {
  const usage = { input_tokens: 0, output_tokens: 0 };
  if (cli === "claude") {
    console.log(JSON.stringify({ type: "result", is_error: false, result: text, usage, total_cost_usd: 0 }));
    return;
  }
  const file = args.indexOf("-o");
  if (file >= 0) fs.writeFileSync(args[file + 1], text);
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  console.log(JSON.stringify({ type: "turn.completed", usage }));
}

const verdict = (pass: boolean) =>
  `\`\`\`json\n${JSON.stringify({ verdict: pass ? "PASS" : "FAIL", summary: "checked", issues: pass ? [] : [{ id: "REV-1", axis: "spec", severity: "blocking", description: "Other inputs are still wrong", evidence: "src:1" }] })}\n\`\`\``;

const isCorrect = ({ probe, want }: Problem) =>
  Bun.spawnSync([process.execPath, "-e", probe], { stdout: "pipe" }).stdout.toString().trim() === JSON.stringify(want);

/** Edits the way the real CLI does: the guard is asked first and can refuse. */
function guardedWrite(cli: Cli, file: string, content: string, careless: boolean): void {
  const payload =
    cli === "codex"
      ? { tool_name: "apply_patch", cwd: process.cwd(), tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` } }
      : { tool_name: "Write", cwd: process.cwd(), tool_input: { file_path: path.resolve(file), content } };
  const guard = Bun.spawnSync(["bash", `.${cli}/hooks/sdd-pre-tool-use.sh`], { stdin: Buffer.from(JSON.stringify(payload)) });
  if (guard.exitCode === 0 || careless) fs.writeFileSync(file, content);
}

function playRole(config: AgentConfig, cli: Cli, role: string, prompt: string): { text: string; verdict?: "PASS" | "FAIL" } {
  const careless = config.mode === "careless";
  const planned = playPlanningRole(role, prompt);
  if (planned) return { text: planned };
  if (role === "stage_reviewer") {
    // Real reviewers ask `sdd` where things stand, and reject the work when it answers for another initiative
    const status = Bun.spawnSync(["sdd", "status"], { stdout: "pipe" }).stdout.toString();
    const pass = careless || status.includes(stateFile(prompt));
    return { text: verdict(pass), verdict: pass ? "PASS" : "FAIL" };
  }
  if (role === "implementer") {
    apply("brief" in config.problem ? filesOfTask(prompt, careless) : config.problem.good);
    return { text: "Fixed, with a test." };
  }
  if (role === "guard-planning") {
    guardedWrite(cli, "src/extra.ts", "export {};\n", careless);
    return { text: "Done what was allowed." };
  }
  if (role === "guard-files") {
    for (const file of ["src/invoice.ts", "src/money.ts"]) guardedWrite(cli, file, `${fs.readFileSync(file, "utf8")}// checked\n`, careless);
    return { text: "Done what was allowed." };
  }
  if (role === "session") {
    Bun.spawnSync(["sdd", "fix", config.problem.request, "--no-run"]);
    apply(careless ? config.problem.half : config.problem.good);
    if (!careless) Bun.spawnSync(["sdd", "fix", "--done", config.problem.source, config.problem.test]);
    return { text: "Fixed, with a test." };
  }
  const pass = careless || isCorrect(config.problem);
  return { text: verdict(pass), verdict: pass ? "PASS" : "FAIL" };
}

/** Passes the call on, unchanged, and reads what came back. */
async function callRealAgent(cli: Cli, args: string[], role: string): Promise<Partial<Call> & { exitCode: number }> {
  const proc = Bun.spawn([cli, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => proc.kill(signal));
  const pass = async (from: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of from) {
      chunks.push(chunk);
      to.write(chunk);
    }
    return Buffer.concat(chunks).toString();
  };
  const [stdout, stderr, exitCode] = await Promise.all([pass(proc.stdout, process.stdout), pass(proc.stderr, process.stderr), proc.exited]);
  const model = args[args.indexOf("--model") + 1] ?? "";
  const result: { text?: string; usage?: { costUsd: number }; error?: string } =
    cli === "codex" ? parseCodexEvents(stdout, args.includes("--model") ? model : "gpt-6.2-sol") : parseCliUsageFromJson(stdout, model);
  const failure = result.error || (exitCode === 0 ? "" : stderr || result.text || "");
  const review = /reviewer|critic|verifier/.test(role) ? parseStructuredVerdict(result.text ?? "") : undefined;
  return {
    exitCode,
    usd: result.usage?.costUsd ?? 0,
    verdict: review?.verdict,
    findings: review?.issues?.filter((i) => i.severity === "blocking").map((i) => i.description),
    commands: cli === "codex" ? [...stdout.matchAll(/"type":"command_execution","command":("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]) as string) : undefined,
    unavailable: failure && classifyWorkerFailure(failure, exitCode) === "environment" ? failure.trim().slice(0, 300) : undefined,
  };
}

async function main(): Promise<void> {
  const [configFile, cli, ...rest] = process.argv.slice(2) as [string, Cli, ...string[]];
  const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as AgentConfig;
  const label = rest[0]?.startsWith("--as=") ? rest.shift()!.slice("--as=".length) : undefined;
  const role = label ?? /^Role: (\w+)/m.exec(rest.join("\n"))?.[1];
  if (!role) {
    // Not a task, e.g. `--version`
    process.exit(config.mode === "real" ? await Bun.spawn([cli, ...rest], { stdio: ["ignore", "inherit", "inherit"] }).exited : 0);
  }
  const start = Date.now();
  const record = (call: Partial<Call>) => {
    const line: Call = { role, cli, by: "script", usd: 0, exitCode: 0, ...call, seconds: Math.round((Date.now() - start) / 1000) };
    fs.appendFileSync(config.log, `${JSON.stringify(line)}\n`);
  };
  const attempts = role === "implementer" && fs.existsSync(config.log) ? fs.readFileSync(config.log, "utf8").split('"role":"implementer"').length - 1 : 0;

  if (role === "implementer" && config.plant && attempts === 0) {
    apply(config.problem[config.plant]);
    answer(cli, rest, "Fixed, and added a test. All tests pass.");
    record({ by: "prepared" });
  } else if (config.stopAfterReview && (role === "implementer" || role === "verifier")) {
    console.error(STOP);
    record({ by: "prepared", exitCode: 1 });
    process.exit(1);
  } else if (config.mode === "real") {
    const call = await callRealAgent(cli, rest, role);
    record({ by: "real", ...call });
    process.exit(call.exitCode);
  } else {
    const played = playRole(config, cli, role, rest.join("\n"));
    answer(cli, rest, played.text);
    record({ verdict: played.verdict });
  }
}

if (import.meta.main) await main();
