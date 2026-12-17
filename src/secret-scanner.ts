import fs from "node:fs";
import path from "node:path";
import { checkInputFileBlob } from "./inputs-hygiene.ts";

export interface SecretFinding {
  rule: string;
  file: string;
  line?: number;
  message: string;
}

export interface SecretScanResult {
  ok: boolean;
  engine: "gitleaks" | "gitleaks+builtin" | "builtin";
  findings: SecretFinding[];
  filesScanned: number;
}

export const SECRET_PATTERNS: Array<{ id: string; label: string; regex: RegExp }> = [
  { id: "anthropic-api-key", label: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "openai-api-key", label: "OpenAI API key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: "github-pat", label: "GitHub token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { id: "gitlab-pat", label: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: "aws-access-key", label: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "gcp-api-key", label: "Google/GCP API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "slack-token", label: "Slack token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { id: "stripe-live-key", label: "Stripe live secret key", regex: /\bsk_live_[0-9a-zA-Z]{24,}\b/ },
  {
    id: "private-key-block",
    label: "Private cryptographic key block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    id: "db-url-with-password",
    label: "Database URL with embedded password",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:(?!replace|placeholder|changeme|example|password|\$\{)[^@\s]{6,}@/i,
  },
];

export function isForbiddenSecretFile(relPath: string): { forbidden: boolean; reason?: string } {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const base = path.basename(norm).toLowerCase();

  // Explicitly allow placeholder/template env files
  if (
    base === ".env.example" ||
    base === ".env.sample" ||
    base === ".env.template" ||
    base.endsWith(".env.example") ||
    base.endsWith(".env.template") ||
    base.endsWith(".env.sample")
  ) {
    return { forbidden: false };
  }

  if (base === ".env" || base.startsWith(".env.")) {
    return { forbidden: true, reason: "Real environment secret file (.env*) must never be committed; commit .env.example instead." };
  }
  if (/\.(pem|key|p12|pfx|jks)$/.test(base) || base === "id_rsa" || base === "id_ed25519") {
    return { forbidden: true, reason: "Private key / certificate material must never be committed." };
  }
  return { forbidden: false };
}

/**
 * Scans a single file path + content for hardcoded secrets or forbidden secret filenames.
 * Never includes raw secret values in returned messages.
 */
export function scanContentForSecrets(relPath: string, content: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const fileCheck = isForbiddenSecretFile(relPath);
  if (fileCheck.forbidden) {
    findings.push({
      rule: "forbidden-secret-file",
      file: relPath,
      message: fileCheck.reason ?? "Forbidden secret file",
    });
  }

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(line)) {
        findings.push({
          rule: pat.id,
          file: relPath,
          line: i + 1,
          message: `Possible ${pat.label} detected (redacted)`,
        });
      }
    }
  }
  return findings;
}

export function isGitleaksAvailable(binOverride?: string): boolean {
  if (process.env.SDD_SECRET_SCANNER?.toLowerCase() === "builtin") return false;
  const bin = binOverride ?? process.env.SDD_GITLEAKS_BIN?.trim() ?? "gitleaks";
  try {
    const proc = Bun.spawnSync([bin, "version"], { stdout: "pipe", stderr: "pipe" });
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Tool-first unstaged directory secret scan using `gitleaks detect --source <dir> --no-git --redact --no-banner`
 * when `gitleaks` is installed on PATH (or via `SDD_GITLEAKS_BIN`). Reused by `checkInputsHygiene()`.
 */
export function scanDirectorySecretsWithGitleaks(
  targetDir: string,
  options?: { configRootDir?: string; gitleaksBin?: string },
): { ran: boolean; findings: SecretFinding[] } {
  const bin = options?.gitleaksBin ?? process.env.SDD_GITLEAKS_BIN?.trim() ?? "gitleaks";
  if (!isGitleaksAvailable(bin)) {
    return { ran: false, findings: [] };
  }
  const resolvedTarget = path.resolve(targetDir);
  if (!fs.existsSync(resolvedTarget)) {
    return { ran: true, findings: [] };
  }

  const glArgs = [bin, "detect", "--source", resolvedTarget, "--no-git", "--redact", "--no-banner"];
  const cfgRoot = options?.configRootDir ? path.resolve(options.configRootDir) : resolvedTarget;
  const cfgPath = path.join(cfgRoot, ".gitleaks.toml");
  if (fs.existsSync(cfgPath)) {
    glArgs.push("--config", cfgPath);
  }

  const gl = Bun.spawnSync(glArgs, { cwd: cfgRoot, stdout: "pipe", stderr: "pipe" });
  if (gl.exitCode === 0) {
    return { ran: true, findings: [] };
  }

  const out = `${new TextDecoder().decode(gl.stdout)}\n${new TextDecoder().decode(gl.stderr)}`.trim();
  const summaryLine =
    out
      .split(/\r?\n/)
      .find((l) => /leaks? found|RuleID|File:/i.test(l))
      ?.trim() ?? "gitleaks detected one or more secrets in directory (redacted)";
  const relDir = path.relative(cfgRoot, resolvedTarget).replaceAll(path.sep, "/") || ".";
  return {
    ran: true,
    findings: [
      {
        rule: "gitleaks",
        file: relDir,
        message: summaryLine.slice(0, 240),
      },
    ],
  };
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

/**
 * Scans currently staged git changes for secrets and forbidden secret files.
 * Uses `gitleaks protect --staged --redact --no-banner` when installed, combined with
 * zero-dep forbidden-file & built-in pattern checks so secret blocking ALWAYS works.
 */
export function scanStagedSecrets(rootDir: string): SecretScanResult {
  const findings: SecretFinding[] = [];
  const stagedFilesRes = runGit(["diff", "--cached", "--name-only", "--diff-filter=ACMR"], rootDir);
  const stagedFiles = stagedFilesRes.ok && stagedFilesRes.stdout
    ? stagedFilesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];

  if (stagedFiles.length === 0) {
    return {
      ok: true,
      engine: isGitleaksAvailable() ? "gitleaks+builtin" : "builtin",
      findings: [],
      filesScanned: 0,
    };
  }

  // 1. Always enforce forbidden secret file guard (.env*, *.pem, *.key, id_rsa)
  for (const rel of stagedFiles) {
    const check = isForbiddenSecretFile(rel);
    if (check.forbidden) {
      findings.push({
        rule: "forbidden-secret-file",
        file: rel,
        message: check.reason ?? "Forbidden secret file staged for commit",
      });
    }
  }

  // 2. Primary engine: gitleaks (if installed on PATH and not forced to builtin)
  const useGitleaks = isGitleaksAvailable();
  if (useGitleaks) {
    const glBin = process.env.SDD_GITLEAKS_BIN?.trim() || "gitleaks";
    const glArgs = [glBin, "protect", "--staged", "--redact", "--no-banner"];
    const cfgPath = path.join(rootDir, ".gitleaks.toml");
    if (fs.existsSync(cfgPath)) {
      glArgs.push("--config", cfgPath);
    }
    const gl = Bun.spawnSync(glArgs, { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
    if (gl.exitCode !== 0) {
      const out = `${new TextDecoder().decode(gl.stdout)}\n${new TextDecoder().decode(gl.stderr)}`.trim();
      const summaryLine =
        out
          .split(/\r?\n/)
          .find((l) => /leaks? found|RuleID|File:/i.test(l))
          ?.trim() ?? "gitleaks detected one or more staged secrets (redacted)";
      findings.push({
        rule: "gitleaks",
        file: "(staged diff)",
        message: summaryLine.slice(0, 240),
      });
    }
  }

  // 3. Built-in defense-in-depth scan on added lines in staged diff (never leaks raw values)
  const diffRes = runGit(["diff", "--cached", "-U0", "--no-color"], rootDir);
  if (diffRes.ok && diffRes.stdout) {
    let currentFile = "(staged diff)";
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      if (line.startsWith("+++ b/")) {
        currentFile = line.slice(6).trim();
        continue;
      }
      if (!line.startsWith("+") || line.startsWith("+++")) continue;
      const added = line.slice(1);
      for (const pat of SECRET_PATTERNS) {
        if (pat.regex.test(added)) {
          const already = findings.some((f) => f.rule === pat.id && f.file === currentFile);
          if (!already) {
            findings.push({
              rule: pat.id,
              file: currentFile,
              message: `Possible ${pat.label} detected in staged diff (redacted)`,
            });
          }
        }
      }
    }
  }

  // 4. Mechanical inputs/ hygiene audit on staged blobs read directly from Git's index (`git show :<path>`)
  for (const rel of stagedFiles) {
    const normRel = rel.replaceAll("\\", "/");
    const inputsIdx = normRel === "inputs" ? -1 : normRel.startsWith("inputs/") ? 0 : normRel.indexOf("/inputs/");
    if (inputsIdx === -1) continue;
    const subInputsRel = inputsIdx === 0 ? normRel : normRel.slice(inputsIdx + 1);
    const blobProc = Bun.spawnSync(["git", "show", `:${rel}`], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
    if (blobProc.exitCode !== 0) continue;
    const blobBytes = new Uint8Array(blobProc.stdout);
    const hygieneFindings = checkInputFileBlob(subInputsRel, blobBytes);
    for (const hf of hygieneFindings) {
      if (hf.severity !== "error") continue;
      // Avoid duplicating secret findings already emitted by step 1/3 for the same file
      if (hf.rule.startsWith("inputs-secret:")) {
        const innerRule = hf.rule.slice("inputs-secret:".length);
        if (findings.some((f) => f.rule === innerRule && f.file === normRel)) continue;
      }
      findings.push({
        rule: hf.rule,
        file: normRel,
        line: hf.line,
        message: hf.message,
      });
    }
  }

  return {
    ok: findings.length === 0,
    engine: useGitleaks ? "gitleaks+builtin" : "builtin",
    findings,
    filesScanned: stagedFiles.length,
  };
}

/**
 * Installs a non-destructive executable `.git/hooks/pre-commit` hook that runs
 * `gitleaks protect --staged --redact` (if installed) plus the SDD built-in secret scanner.
 */
export function installGitPreCommitHook(rootDir: string): { installed: boolean; hookPath: string; reason?: string } {
  const gitDirRes = runGit(["rev-parse", "--git-dir"], rootDir);
  if (!gitDirRes.ok || !gitDirRes.stdout) {
    return { installed: false, hookPath: "", reason: "Not a git repository" };
  }
  const gitDir = path.isAbsolute(gitDirRes.stdout) ? gitDirRes.stdout : path.resolve(rootDir, gitDirRes.stdout);
  const hooksDir = path.join(gitDir, "hooks");
  const hookPath = path.join(hooksDir, "pre-commit");

  const marker = "# GENERATED BY sdd-framework (secret-guard pre-commit hook)";
  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, "utf8");
    if (!existing.includes(marker)) {
      return { installed: false, hookPath, reason: "Existing custom pre-commit hook preserved" };
    }
  }

  const cliAbsPath = path.resolve(import.meta.dir, "cli.ts").replaceAll("\\", "/");
  const script = `#!/usr/bin/env bash
${marker}
set -euo pipefail

# 1. Primary OSS scanner: gitleaks (if installed)
if command -v gitleaks >/dev/null 2>&1; then
  gitleaks protect --staged --redact --no-banner
fi

# 2. Zero-dep SDD staged secret & .env/.pem/.key blocker
if command -v bun >/dev/null 2>&1 && [ -f "${cliAbsPath}" ]; then
  bun "${cliAbsPath}" secrets --staged --root "$(git rev-parse --show-toplevel)"
fi
`;

  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(hookPath, script, { encoding: "utf8", mode: 0o755 });
  return { installed: true, hookPath };
}
