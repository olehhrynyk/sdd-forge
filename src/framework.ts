import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertSafeGlobalStateFile } from "./factory/concurrency.ts";
import { runCommand } from "./run-command.ts";

/**
 * Where the framework is installed, and how projects outside of it refer to it.
 *
 * A project config may point into the framework with `@sdd/<path>` (e.g. `@sdd/skills/core`). The reference resolves
 * against whichever copy of the framework is running, so nothing machine-specific is ever committed.
 */
export const FRAMEWORK_ROOT = path.resolve(import.meta.dir, "..");
const FRAMEWORK_REF = "@sdd/";
const CLI_ENTRY = path.join(FRAMEWORK_ROOT, "src/cli.ts");

export const frameworkRef = (subPath: string): string => `${FRAMEWORK_REF}${subPath}`;
export const isFrameworkRef = (configuredPath: string): boolean => configuredPath.startsWith(FRAMEWORK_REF);

/** Resolves a path from a project's `.sdd/*.yaml`: `@sdd/...` inside the framework, anything else inside the project. */
export function resolveConfiguredPath(rootDir: string, configuredPath: string): string {
  return isFrameworkRef(configuredPath)
    ? path.join(FRAMEWORK_ROOT, configuredPath.slice(FRAMEWORK_REF.length))
    : path.resolve(rootDir, configuredPath);
}

function readPackageJson(): { version?: string; scripts?: Record<string, string> } {
  try {
    return JSON.parse(fs.readFileSync(path.join(FRAMEWORK_ROOT, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

export const frameworkVersion = (): string => readPackageJson().version ?? "unknown";

/** What a version of ours looks like. A company can give its own copy another one, such as a date. */
export const isOurBuild = (text: unknown): text is string => typeof text === "string" && /^\d\.\d{1,2}\.\d{1,2}(?: \([0-9a-f]{7}\))?$/.test(text);

let build: string | undefined;
/** The version with the commit it was installed from, as in `0.1.0 (1a2b3c4)`. The number alone does not change often. */
export function frameworkBuild(): string {
  build ??= [frameworkVersion(), readCommit()].filter(Boolean).join(" ");
  return build;
}

function readCommit(): string {
  // `bun add github:...` leaves `<owner>-<repository>-<commit>` there
  const tag = path.join(FRAMEWORK_ROOT, ".bun-tag");
  let commit = fs.existsSync(tag) ? (/-([0-9a-f]{7,40})\s*$/.exec(fs.readFileSync(tag, "utf8"))?.[1] ?? "") : "";
  // Only in a checkout of its own. Somewhere inside another repository, Git would name a commit of that one
  if (!commit && fs.existsSync(path.join(FRAMEWORK_ROOT, ".git"))) {
    // Inside a Git hook these name the repository of the hook
    const head = runCommand(["git", "rev-parse", "HEAD"], { cwd: FRAMEWORK_ROOT, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    if (head.exitCode === 0) commit = head.stdout.toString().trim();
  }
  return commit && `(${commit.slice(0, 7)})`;
}

/** True for the framework checkout itself and the products that live inside it. */
export function isInsideFramework(dir: string): boolean {
  let existing = path.resolve(dir);
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const rel = path.relative(fs.realpathSync(FRAMEWORK_ROOT), fs.realpathSync(existing));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// --- Commands ---------------------------------------------------------------------------------

let scriptCommands: Map<string, string> | undefined;

/** `package.json` scripts that are plain CLI calls: `ui` -> `factory ui`, `compile:check` -> `compile --check`. */
function cliScripts(): Map<string, string> {
  scriptCommands ??= new Map(
    Object.entries(readPackageJson().scripts ?? {}).flatMap(([name, command]) => {
      const m = /^bun (?:--no-env-file )?src\/cli\.ts (.+)$/.exec(command);
      return m ? [[name, m[1]] as const] : [];
    }),
  );
  return scriptCommands;
}

/**
 * Rewrites checkout commands (`bun src/cli.ts X`, `bun run X -- --flag`) to the installed `sdd X --flag`.
 * Only for text we wrote ourselves: a team's own `bun run docs` must stay theirs.
 */
export function toInstalledCommands(text: string): string {
  return text
    .replace(/\bbun skills\/packs\/open-data-product\/scripts\/validate-odps\.ts\b/g, "sdd odps validate")
    .replace(/\bbun src\/cli\.ts\b/g, "sdd")
    .replace(/\bbun run ([a-z]+(?::[a-z]+)*)((?: [a-z][\w-]*)*)(?: --(?=[ `"'\n]|$))?/g, (whole, script, args) => {
      const command = cliScripts().get(script);
      return command ? `sdd ${command}${args}` : whole;
    });
}

/** Where a pack's checklists and templates, and shared references, are copied inside a project using an installed framework. */
export function toProjectResources(text: string): string {
  return text
    .replace(/\bskills\/packs\/([\w-]+)\/(?!skills\/)/g, ".sdd/packs/$1/")
    .replace(/\bskills\/upstream\/[\w-]+\/references\//g, ".sdd/references/");
}

/** Rewrites framework text so every command and file it mentions exists in a project using an installed framework. */
export function toInstalledText(text: string, skillsDir: string): string {
  const skillLinks = /\bskills\/(?:core|upstream\/[\w-]+|packs\/[\w-]+\/skills)\/([\w-]+)\/SKILL\.md/g;
  return toProjectResources(toInstalledCommands(text).replace(skillLinks, `${skillsDir}/$1/SKILL.md`));
}

/** Command hints for the person running this process: `sdd ...`, unless they are working inside the framework checkout. */
export function commandHint(text: string): string {
  return isInsideFramework(process.cwd()) ? text : toInstalledCommands(text);
}

const MCP_SCRIPTS = ["context-graph", "context-board", "git-pr", "qa-findings", "sqlite-readonly"] as const;
export type BundledMcpServer = (typeof MCP_SCRIPTS)[number];
export const BUNDLED_MCP_SERVERS: readonly string[] = MCP_SCRIPTS;

export const mcpServerScript = (name: BundledMcpServer): string =>
  path.join(FRAMEWORK_ROOT, "scripts/mcp", `${name}-mcp.ts`);

/** How a project's `.mcp.json` starts one of our servers without naming a path outside the repository. */
export function mcpServerCommand(rootDir: string, name: BundledMcpServer): { command: string; args: string[] } {
  return isInsideFramework(rootDir)
    ? { command: "bun", args: [path.relative(rootDir, mcpServerScript(name))] }
    : { command: "sdd", args: ["mcp", name] };
}

/**
 * Makes `sdd` available to every process we start (workers, tools, MCP servers), as the copy that is running now,
 * whether or not it is installed globally. Called once by the CLI.
 */
export function putSddOnPath(): void {
  if (process.platform === "win32") return;
  try {
    const key = crypto.createHash("sha256").update(`${process.execPath}\0${CLI_ENTRY}`).digest("hex").slice(0, 12);
    // Reject symlinked global state directories/ancestors before creating the shim
    const shim = assertSafeGlobalStateFile(path.join("bin", key, "sdd"), "sdd shim");
    const binDir = path.dirname(shim);
    // Without the flag Bun reads the `.env` of the folder it is started in, and that could move the operator's own settings
    const script = `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI_ENTRY}' "$@"\n`;
    // One of an earlier version does not have it
    if (!fs.existsSync(shim) || fs.readFileSync(shim, "utf8") !== script) {
      fs.mkdirSync(binDir, { recursive: true });
      assertSafeGlobalStateFile(path.join("bin", key, "sdd"), "sdd shim");
      const staged = `${shim}.${process.pid}`;
      fs.writeFileSync(staged, script, { mode: 0o755 });
      fs.renameSync(staged, shim);
    }
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  } catch {
    // Read-only or symlinked global state directory: a globally installed `sdd` still works
  }
}
