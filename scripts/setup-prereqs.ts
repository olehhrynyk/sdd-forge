#!/usr/bin/env bun
/**
 * Pluggable SDD Framework — Prerequisites Checker & Installer
 *
 * Usage:
 *   bun run setup:check                      # Read-only status table of all core & optional tools
 *   bun run setup:check -- --json            # Machine-readable JSON status report
 *   bun run setup                            # Interactive installer for missing prerequisites
 *   bun run setup -- --only codegraph,graphify --yes   # Non-interactive install of selected tools
 */
import { createInterface } from "node:readline/promises";

interface PrereqSpec {
  id: string;
  category: "core" | "agent" | "vcs" | "graph" | "orchestrator";
  label: string;
  required: boolean;
  checkCmd: string[];
  versionRegex?: RegExp;
  installCmds: {
    mac?: string[];
    linux?: string[];
    fallbackNote: string;
  };
  fallbackWhenMissing: string;
}

const PREREQS: PrereqSpec[] = [
  {
    id: "bun",
    category: "core",
    label: "Bun runtime (>= 1.3)",
    required: true,
    checkCmd: ["bun", "--version"],
    installCmds: {
      mac: ["bash", "-lc", "curl -fsSL https://bun.sh/install | bash"],
      linux: ["bash", "-lc", "curl -fsSL https://bun.sh/install | bash"],
      fallbackNote: "curl -fsSL https://bun.sh/install | bash",
    },
    fallbackWhenMissing: "Required to run SDD CLI & tests",
  },
  {
    id: "git",
    category: "core",
    label: "Git CLI",
    required: true,
    checkCmd: ["git", "--version"],
    installCmds: {
      mac: ["brew", "install", "git"],
      linux: ["sudo", "apt-get", "install", "-y", "git"],
      fallbackNote: "Install Git via Xcode CLT or package manager",
    },
    fallbackWhenMissing: "Required for worktrees & branch/PR workflows",
  },
  {
    id: "sqlite3",
    category: "core",
    label: "SQLite3 CLI",
    required: false,
    checkCmd: ["sqlite3", "--version"],
    installCmds: {
      mac: ["brew", "install", "sqlite"],
      linux: ["sudo", "apt-get", "install", "-y", "sqlite3"],
      fallbackNote: "Bundled bun:sqlite works without sqlite3 CLI",
    },
    fallbackWhenMissing: "Bundled bun:sqlite & sqlite_readonly_mcp still work",
  },
  {
    id: "gitleaks",
    category: "core",
    label: "Gitleaks Secret Scanner (pre-commit + Factory commit guard)",
    required: false,
    checkCmd: ["gitleaks", "version"],
    installCmds: {
      mac: ["brew", "install", "gitleaks"],
      linux: ["bash", "-lc", "brew install gitleaks || go install github.com/gitleaks/gitleaks/v8@latest"],
      fallbackNote: "brew install gitleaks  (https://github.com/gitleaks/gitleaks)",
    },
    fallbackWhenMissing: "Zero-dep built-in SDD secret & .env/.pem/.key scanner still blocks commits",
  },
  {
    id: "claude",
    category: "agent",
    label: "Claude Code CLI (claude-cli driver)",
    required: false,
    checkCmd: ["claude", "--version"],
    installCmds: {
      mac: ["npm", "install", "-g", "@anthropic-ai/claude-code"],
      linux: ["npm", "install", "-g", "@anthropic-ai/claude-code"],
      fallbackNote: "npm install -g @anthropic-ai/claude-code",
    },
    fallbackWhenMissing: "Offline mock & codex-cli drivers still work",
  },
  {
    id: "codex",
    category: "agent",
    label: "OpenAI Codex CLI (codex-cli driver)",
    required: false,
    checkCmd: ["codex", "--version"],
    installCmds: {
      mac: ["npm", "install", "-g", "@openai/codex"],
      linux: ["npm", "install", "-g", "@openai/codex"],
      fallbackNote: "npm install -g @openai/codex",
    },
    fallbackWhenMissing: "Single-driver claude-cli, antigravity-cli, or offline mock still works",
  },
  {
    id: "agy",
    category: "agent",
    label: "Google Antigravity CLI (antigravity-cli driver)",
    required: false,
    checkCmd: ["bash", "-c", "command -v agy >/dev/null && echo 'agy installed'"],
    installCmds: {
      fallbackNote: "Install Antigravity CLI from https://antigravity.google/docs/cli/reference.md",
    },
    fallbackWhenMissing: "claude-cli, codex-cli, openhands, and offline mock drivers still work",
  },
  {
    id: "openhands",
    category: "agent",
    label: "OpenHands CLI / SDK (openhands model-agnostic sandboxed driver)",
    required: false,
    checkCmd: ["bash", "-c", "command -v openhands >/dev/null && openhands --version"],
    installCmds: {
      mac: ["bash", "-lc", "command -v uv >/dev/null && uv tool install openhands-ai || pip3 install --user openhands-ai"],
      linux: ["bash", "-lc", "command -v uv >/dev/null && uv tool install openhands-ai || pip3 install --user openhands-ai"],
      fallbackNote: "uv tool install openhands-ai  (or use Docker via infra/kestra-openhands/)",
    },
    fallbackWhenMissing: "Local claude-cli, codex-cli, and mock drivers still work",
  },
  {
    id: "gh",
    category: "vcs",
    label: "GitHub CLI (factory.vcs.provider: github)",
    required: false,
    checkCmd: ["gh", "--version"],
    installCmds: {
      mac: ["brew", "install", "gh"],
      linux: ["sudo", "apt-get", "install", "-y", "gh"],
      fallbackNote: "https://cli.github.com/",
    },
    fallbackWhenMissing: "Local Git PR workflow (local-git) works offline",
  },
  {
    id: "glab",
    category: "vcs",
    label: "GitLab CLI (factory.vcs.provider: gitlab)",
    required: false,
    checkCmd: ["glab", "--version"],
    installCmds: {
      mac: ["brew", "install", "glab"],
      linux: ["sudo", "apt-get", "install", "-y", "glab"],
      fallbackNote: "https://gitlab.com/gitlab-org/cli",
    },
    fallbackWhenMissing: "Local Git PR workflow (local-git) works offline",
  },
  {
    id: "codegraph",
    category: "graph",
    label: "CodeGraph / CodeGraphContext (context_graph.provider: codegraph)",
    required: false,
    checkCmd: ["bash", "-c", "command -v codegraph >/dev/null && codegraph --version || (command -v cgc >/dev/null && cgc --version)"],
    installCmds: {
      mac: ["bash", "-lc", "npm install -g @colbymchenry/codegraph || (command -v uv >/dev/null && uv tool install codegraphcontext)"],
      linux: ["bash", "-lc", "npm install -g @colbymchenry/codegraph || (command -v uv >/dev/null && uv tool install codegraphcontext)"],
      fallbackNote: "npm install -g @colbymchenry/codegraph  (or uv tool install codegraphcontext)",
    },
    fallbackWhenMissing: "Auto-falls back to bundled zero-dep sdd_context_graph MCP",
  },
  {
    id: "graphify",
    category: "graph",
    label: "Graphify Knowledge Graph (context_graph.provider: graphify)",
    required: false,
    checkCmd: ["bash", "-c", "command -v graphify >/dev/null && graphify --version || python3 -c 'import graphify; print(\"graphify-py\")'"],
    installCmds: {
      mac: ["bash", "-lc", "command -v uv >/dev/null && uv tool install graphifyy || pip3 install --user graphifyy"],
      linux: ["bash", "-lc", "command -v uv >/dev/null && uv tool install graphifyy || pip3 install --user graphifyy"],
      fallbackNote: "uv tool install graphifyy  (or pip3 install graphifyy)",
    },
    fallbackWhenMissing: "Auto-falls back to bundled zero-dep sdd_context_graph MCP",
  },
  {
    id: "docker",
    category: "orchestrator",
    label: "Docker (for local Kestra / OpenHands containers)",
    required: false,
    checkCmd: ["docker", "--version"],
    installCmds: {
      mac: ["brew", "install", "--cask", "docker"],
      linux: ["bash", "-lc", "curl -fsSL https://get.docker.com | sh"],
      fallbackNote: "Install Docker Desktop or Colima",
    },
    fallbackWhenMissing: "Local Bun orchestrator & Kestra YAML export still work",
  },
];

interface CheckResult {
  id: string;
  category: PrereqSpec["category"];
  label: string;
  required: boolean;
  installed: boolean;
  version: string | null;
  installHint: string;
  fallbackWhenMissing: string;
}

async function checkPrereq(spec: PrereqSpec): Promise<CheckResult> {
  const missingResult: CheckResult = {
    id: spec.id,
    category: spec.category,
    label: spec.label,
    required: spec.required,
    installed: false,
    version: null,
    installHint: spec.installCmds.fallbackNote,
    fallbackWhenMissing: spec.fallbackWhenMissing,
  };

  // Fast-path: if the executable isn't on PATH at all, skip spawning a subprocess
  const headBin = spec.checkCmd[0];
  if (headBin && headBin !== "bash" && headBin !== "sh" && !Bun.which(headBin)) {
    return missingResult;
  }

  try {
    const proc = Bun.spawn(spec.checkCmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, 2_500);
    try {
      const [exitCode, rawOut] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text().catch(() => ""),
      ]);
      if (timedOut || exitCode !== 0) return missingResult;
      const out = rawOut.trim().split("\n")[0] ?? "";
      return {
        ...missingResult,
        installed: true,
        version: (out || "installed").slice(0, 50),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return missingResult;
  }
}

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue;
    if (a === "-y") {
      flags.yes = true;
    } else if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    }
  }
  return flags;
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const checkOnly = Boolean(flags.check);
  const asJson = Boolean(flags.json);
  const autoYes = Boolean(flags.yes);
  const onlyList =
    typeof flags.only === "string"
      ? flags.only
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : null;

  const selected = onlyList ? PREREQS.filter((p) => onlyList.includes(p.id)) : PREREQS;
  const results = await Promise.all(selected.map(checkPrereq));

  if (asJson) {
    console.log(JSON.stringify({ platform: process.platform, results }, null, 2));
    return;
  }

  console.log("=== Pluggable SDD Framework — Prerequisites Status ===");
  for (const r of results) {
    const badge = r.installed ? "[OK]     " : r.required ? "[MISSING]" : "[OPT]    ";
    const detail = r.installed ? r.version : `missing -> ${r.fallbackWhenMissing}`;
    console.log(`  ${badge} ${r.id.padEnd(11)} | ${r.category.padEnd(12)} | ${detail}`);
  }

  const missing = results.filter((r) => !r.installed);
  if (missing.length === 0) {
    console.log("\nAll selected prerequisites are installed!");
    return;
  }

  if (checkOnly) {
    console.log(`\n${missing.length} optional/missing tool(s) detected. Install with:`);
    console.log(`  bun run setup                                 # interactive install`);
    console.log(`  bun run setup -- --only codegraph,graphify -y # install specific tools`);
    return;
  }

  const platformKey = process.platform === "darwin" ? "mac" : "linux";
  console.log(`\nReady to install ${missing.length} missing tool(s): ${missing.map((m) => m.id).join(", ")}`);
  if (!autoYes) {
    if (!process.stdin.isTTY) {
      console.log("Non-interactive shell detected. Re-run with `--yes` (or `-y`) to install automatically.");
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question("Proceed with installation? [y/N]: ")).trim().toLowerCase();
    rl.close();
    if (answer !== "y" && answer !== "yes") {
      console.log("Cancelled by user.");
      return;
    }
  }

  for (const m of missing) {
    const spec = PREREQS.find((p) => p.id === m.id)!;
    const cmd = spec.installCmds[platformKey];
    if (!cmd) {
      console.log(`\n[SKIP] ${spec.id}: manual install required -> ${spec.installCmds.fallbackNote}`);
      continue;
    }
    console.log(`\n[INSTALL] ${spec.id}: ${cmd.join(" ")}`);
    const proc = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
    if (proc.exitCode === 0) {
      console.log(`  [PASS] Installed ${spec.id}`);
    } else {
      console.warn(`  [WARN] Failed to install ${spec.id} (exit=${proc.exitCode}). Manual hint: ${spec.installCmds.fallbackNote}`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
