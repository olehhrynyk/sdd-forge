import { expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type RunFactoryOptions, runFactory } from "../../src/factory/orchestrator.ts";
import type { WorkerBrief, WorkerResult } from "../../src/factory/types.ts";
import { onboardProject } from "../../src/onboard.ts";
import { REPO_ROOT } from "./fixture.ts";

export const tempDirs: string[] = [];
/** For `afterEach`. Not registered here: a helper is loaded once, for the first file that uses it. */
export const removeTempDirs = () => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
};

export const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
export const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
export function git(dir: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString();
}

export const TOTAL = `// TODO: support other currencies
export const total = (prices: number[]) => Math.floor(prices.reduce((sum, p) => sum + p * 100, 0)) / 100;
`;
export const TEST_FILE = `import { expect, test } from "bun:test";
import { total } from "../src/total.ts";
test("adds", () => expect(total([1, 2])).toBe(3));
`;

/** An ordinary repository on `trunk` (there is no `main`), onboarded and committed. */
export function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-fix-"));
  tempDirs.push(dir);
  write(dir, "src/total.ts", TOTAL);
  write(dir, "tests/total.test.ts", TEST_FILE);
  write(dir, "package.json", JSON.stringify({ name: "shop", scripts: { test: "bun test" } }));
  write(dir, "bun.lock", "");
  git(dir, "init", "-q", "-b", "trunk");
  // Or git packs the repository in the background while a test clones it
  git(dir, "config", "gc.auto", "0");
  git(dir, "config", "maintenance.auto", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  onboardProject(REPO_ROOT, { target: dir, packs: [], factory: { driver: "claude-cli", reviewer_driver: "claude-cli" } });
  // As in projects whose settings still name a branch that does not exist
  write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace('base_branch: "trunk"', 'base_branch: "main"'));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "sdd");
  return dir;
}

export const goodFix = (cwd: string) => {
  write(cwd, "src/total.ts", read(cwd, "src/total.ts").replace("Math.floor", "Math.round"));
  write(cwd, "tests/total.test.ts", `${read(cwd, "tests/total.test.ts")}test("rounds", () => expect(total([1.005, 1.005])).toBe(2.01));\n`);
};

/** Runs the Factory on a fix with `implement` standing in for the implementer. Reviewers pass unless told otherwise. */
export async function run(
  dir: string,
  id: string,
  implement: (cwd: string, brief: WorkerBrief) => unknown,
  options: Partial<RunFactoryOptions> & { review?: (brief: WorkerBrief) => Partial<WorkerResult>; other?: (brief: WorkerBrief) => Partial<WorkerResult> } = {},
) {
  const { review, other, ...runOptions } = options;
  const briefs: WorkerBrief[] = [];
  const result = await runFactory({
    rootDir: dir,
    initiativeId: id,
    driverId: "mock",
    autonomyRung: "draft",
    enforceDiffScope: true,
    runTestGate: true,
    ...runOptions,
    mockHandler: async (brief) => {
      briefs.push(brief);
      // A real agent stops when a file it is told to read is missing
      expect(brief.pointers.filter((p) => !fs.existsSync(path.join(brief.cwd, p)))).toEqual([]);
      if (brief.role === "implementer") await implement(brief.cwd, brief);
      return { ok: true, summary: `${brief.role} done`, durationMs: 1, ...(brief.role.startsWith("reviewer") ? review?.(brief) : brief.role === "implementer" ? {} : other?.(brief)) };
    },
  });
  return { result, briefs };
}
