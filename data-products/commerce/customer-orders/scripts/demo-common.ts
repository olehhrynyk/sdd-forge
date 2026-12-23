import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");

/** The demos ask for it before they change any file. */
export function demoSalt(): string {
  const salt = process.env.CUSTOMER_EMAIL_SALT;
  if (salt) return salt;
  console.error("[sdd-demo] CUSTOMER_EMAIL_SALT is not set, and there is no fallback for it. Any value will do for the demo:");
  console.error("  export CUSTOMER_EMAIL_SALT=only-for-the-demo");
  process.exit(1);
}

/** Runs one of the scripts that replace the files of the product, with the options of this one. Ends here when it refuses. */
export function replaceFiles(script: "scripts/clean-demo.ts" | "scripts/init-blank.ts"): void {
  const proc = Bun.spawnSync([process.execPath, script, ...process.argv.slice(2)], { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) process.exit(proc.exitCode);
}

/**
 * Runs the Factory so that all tasks work in this folder. Usually each one gets a copy of the last commit and is merged into
 * the current branch. The files of a demo are not committed, and a demo should not commit anything.
 */
export async function inThisFolder<T>(run: () => Promise<T>): Promise<T> {
  const file = path.join(root, ".sdd/config.yaml");
  const config = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, config.replace(/^(\s*worktree_isolation:)\s*true\b/m, "$1 false"), "utf8");
  try {
    return await run();
  } finally {
    fs.writeFileSync(file, config, "utf8");
  }
}
