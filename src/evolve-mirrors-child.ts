// A program of its own, started by `checkCompiledArtifactsConformant()`. Never import it: that would run it.
import fs from "node:fs";
import path from "node:path";
import type { CompileAnswer, CompileJob } from "./evolve-mirrors.ts";

const ROOT_GUARD_SCRIPT = "scripts/build-root-guard.ts";

/** Compiles into `baseDir`, never into the worktree. */
async function answerJob(compilerDir: string, jobFile: string): Promise<void> {
  const { root, baseDir, projects, out } = JSON.parse(fs.readFileSync(jobFile, "utf8")) as CompileJob;
  const { compileProject } = (await import(path.join(compilerDir, "compiler.ts"))) as typeof import("./compiler.ts");
  const problems: string[] = [];
  for (const rel of projects) {
    const rootDir = path.join(root, rel);
    const planAgainstDir = path.join(baseDir, rel);
    try {
      const { drifted } = compileProject({ rootDir, checkOnly: true });
      problems.push(...drifted.map((d) => `Generated file is ${d.reason}, run 'bun src/cli.ts compile --root ${rel}': ${path.posix.join(rel, d.path)}`));
      fs.mkdirSync(planAgainstDir, { recursive: true });
      compileProject({ rootDir, planAgainstDir });
    } catch (err) {
      problems.push(`${rel} cannot be compiled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const guardScript = path.join(root, ROOT_GUARD_SCRIPT);
  const rootGuard = fs.existsSync(guardScript)
    ? ((await import(guardScript)) as { rootGuardFiles: () => Record<string, string> }).rootGuardFiles()
    : {};
  fs.writeFileSync(out, JSON.stringify({ problems, rootGuard } satisfies CompileAnswer));
}

await answerJob(process.argv[2], process.argv[3]);
