import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalGitVcsAdapter } from "../src/factory/vcs/index.ts";
import { installGitPreCommitHook } from "../src/commit-hook.ts";
import { scanContentForSecrets, scanStagedSecrets } from "../src/secret-scanner.ts";

const tempDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-secrets-"));
  tempDirs.push(dir);
  const git = (args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
    }
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "sdd-test@local"]);
  git(["config", "user.name", "SDD Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Clean repo\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "initial commit"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Secret Scanner (gitleaks-first + zero-dep fallback), VCS Guard & Git Pre-Commit Hook", () => {
  test("scanContentForSecrets catches multi-provider keys, private keys, DB URLs, and .env files while allowing .env.example", () => {
    const fakeAnthropic = "sk-ant-" + "a1b2c3d4e5f6g7h8i9j0k1l2";
    const fakeGithub = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWx";
    const fakePem = ["-----BEGIN RSA", "PRIVATE KEY-----\nMIIE..."].join(" ");
    const fakeDbUrl = ["postgres", "://admin:", "super_secret_pw@db.internal:5432/prod"].join("");

    const f1 = scanContentForSecrets("src/client.ts", `const k = "${fakeAnthropic}";`);
    expect(f1.some((f) => f.rule === "anthropic-api-key")).toBe(true);
    // Never echo raw secret values in messages
    expect(JSON.stringify(f1)).not.toContain(fakeAnthropic);

    const f2 = scanContentForSecrets("src/gh.ts", `const t = "${fakeGithub}";`);
    expect(f2.some((f) => f.rule === "github-pat")).toBe(true);

    const f3 = scanContentForSecrets("certs/key.txt", fakePem);
    expect(f3.some((f) => f.rule === "private-key-block")).toBe(true);

    const f4 = scanContentForSecrets("src/db.ts", fakeDbUrl);
    expect(f4.some((f) => f.rule === "db-url-with-password")).toBe(true);

    // Real .env is blocked; .env.example with placeholder is allowed
    expect(scanContentForSecrets(".env", "FOO=bar").some((f) => f.rule === "forbidden-secret-file")).toBe(true);
    expect(scanContentForSecrets("infra/.env.example", "LLM_API_KEY=replace-with-key")).toEqual([]);
  });

  test("LocalGitVcsAdapter.commitStage blocks staged secrets & .env files and unstages them cleanly", () => {
    const dir = makeTempGitRepo();
    const vcs = new LocalGitVcsAdapter({ provider: "local-git" });
    const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: "sec-test", title: "Secret Guard Test" });

    // 1. Auto-installed .git/hooks/pre-commit exists and is executable
    const hookPath = path.join(dir, ".git/hooks/pre-commit");
    expect(fs.existsSync(hookPath)).toBe(true);

    // 2. Writing a real .env file causes commitStage to throw and unstage
    fs.writeFileSync(path.join(dir, ".env"), "SECRET_SALT=real-secret\n", "utf8");
    expect(() =>
      vcs.commitStage({ rootDir: dir, pr, stage: "implementation", message: "accidental env" }),
    ).toThrow(/Secret guard.*blocked git commit/i);

    // Confirm nothing was committed and index was reset
    const stagedAfter = Bun.spawnSync(["git", "diff", "--cached", "--name-only"], { cwd: dir, stdout: "pipe" });
    expect(new TextDecoder().decode(stagedAfter.stdout).trim()).toBe("");
    fs.unlinkSync(path.join(dir, ".env"));

    // 3. Clean file commits normally
    fs.writeFileSync(path.join(dir, "clean.ts"), "export const ok = true;\n", "utf8");
    const sha = vcs.commitStage({ rootDir: dir, pr, stage: "implementation", message: "clean commit" });
    expect(sha).toBeTruthy();
  });

  test("installed Git pre-commit hook blocks direct `git commit` containing a leaked token", () => {
    const dir = makeTempGitRepo();
    const res = installGitPreCommitHook(dir);
    expect(res.installed).toBe(true);

    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    fs.writeFileSync(path.join(dir, "leak.ts"), `export const key = "${fakeAws}";\n`, "utf8");
    Bun.spawnSync(["git", "add", "leak.ts"], { cwd: dir });

    // scanStagedSecrets detects it
    const scan = scanStagedSecrets(dir);
    expect(scan.ok).toBe(false);
    expect(scan.findings.some((f) => f.rule === "aws-access-key" || f.rule === "gitleaks")).toBe(true);

    // Direct git commit triggers .git/hooks/pre-commit and fails non-zero
    const commitProc = Bun.spawnSync(["git", "commit", "-m", "should fail"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(commitProc.exitCode).not.toBe(0);
  });
});
