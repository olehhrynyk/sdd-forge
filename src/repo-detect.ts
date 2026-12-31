import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./run-command.ts";
import type { FactoryDriverId } from "./types.ts";

/** What onboarding can tell about an existing repository from its files, so that defaults fit it. */

const has = (dir: string, ...names: string[]): boolean => names.some((name) => fs.existsSync(path.join(dir, name)));

function read(dir: string, name: string): string {
  const file = path.join(dir, name);
  try {
    // Reading a named pipe would wait for ever
    return fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

function packageTestScript(dir: string): string | undefined {
  try {
    const script = (JSON.parse(read(dir, "package.json")) as { scripts?: { test?: string } }).scripts?.test;
    return script && !script.includes("no test specified") ? script : undefined;
  } catch {
    return undefined;
  }
}

/** The command that runs the repository's whole test suite, or undefined when its files do not say. */
export function detectTestCommand(dir: string): string | undefined {
  const python = has(dir, "uv.lock") ? "uv run pytest" : has(dir, "poetry.lock") ? "poetry run pytest" : "pytest";
  if (packageTestScript(dir)) {
    if (has(dir, "bun.lock", "bun.lockb")) return "bun run test";
    if (has(dir, "pnpm-lock.yaml")) return "pnpm test";
    if (has(dir, "yarn.lock")) return "yarn test";
    return "npm test";
  }
  if (/^test:/m.test(read(dir, "Makefile"))) return "make test";
  if (has(dir, "pytest.ini", "conftest.py", "tests/conftest.py") || /pytest/.test(read(dir, "pyproject.toml") + read(dir, "setup.cfg") + read(dir, "tox.ini"))) return python;
  if (has(dir, "go.mod")) return "go test ./...";
  if (has(dir, "Cargo.toml")) return "cargo test";
  if (has(dir, "gradlew")) return "./gradlew test";
  if (has(dir, "build.gradle", "build.gradle.kts")) return "gradle test";
  if (has(dir, "mvnw")) return "./mvnw test";
  if (has(dir, "pom.xml")) return "mvn test";
  if (has(dir, "mix.exs")) return "mix test";
  if (has(dir, "Gemfile")) return has(dir, "spec") ? "bundle exec rspec" : "bundle exec rake test";
  if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => /\.(sln|slnx|csproj)$/.test(f))) return "dotnet test";
  if (has(dir, "bun.lock", "bun.lockb")) return "bun test";
  return undefined;
}

/** Files that suggest the data packs would be useful. Empty for everything else. */
export function detectDataSignals(dir: string): string[] {
  return ["dbt_project.yml", "odps.yaml", "contracts/odcs", "dags", "airflow", "databricks.yml", "sqlmesh.yaml", "dagster.yaml"].filter((f) => has(dir, f));
}

/** The branch changes go to: what the remote calls its default, or the branch checked out now. */
export function detectBaseBranch(dir: string): string {
  const git = (...args: string[]) => runCommand(["git", ...args], { cwd: dir }).stdout.toString().trim();
  if (!fs.existsSync(dir)) return "main";
  return git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").replace(/^origin\//, "") || git("branch", "--show-current") || "main";
}

/** A driver for the work, and one for reviews: another vendor's when two CLIs are installed. */
export function pickDrivers(installed: (bin: string) => boolean): { driver: FactoryDriverId; reviewer: FactoryDriverId } {
  const available = (
    [
      ["claude", "claude-cli"],
      ["codex", "codex-cli"],
      ["agy", "antigravity-cli"],
    ] as const
  ).flatMap(([bin, id]) => (installed(bin) ? [id] : []));
  const driver = available[0] ?? "claude-cli";
  return { driver, reviewer: available[1] ?? driver };
}
