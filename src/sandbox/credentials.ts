import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SandboxProviderKind = "playwright" | "claude" | "codex" | "antigravity" | "generic";

export interface PreparedSandboxCredentials {
  env: Record<string, string>;
  mounts: Array<{ hostPath: string; containerPath: string; readOnly: true }>;
  warnings: string[];
  cleanup: () => void;
}

const PROVIDER_ENV_ALLOWLIST: Record<SandboxProviderKind, string[]> = {
  playwright: [],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "OPENAI_BASE_URL"],
  antigravity: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT"],
  generic: [],
};

/**
 * Prepares strictly scoped, least-privilege credentials for a sandboxed container run.
 * Never mounts `$HOME`, `.ssh`, `.gitconfig`, or OS Keychain.
 */
export function prepareSandboxCredentials(
  provider: SandboxProviderKind,
  opts?: {
    passEnv?: string[];
    sourceEnv?: Record<string, string | undefined>;
    /** Explicit opt-in to copy a single provider auth file (e.g. `~/.codex/auth.json`) into a 0700 tmpdir mounted read-only and shredded on cleanup. */
    allowFileAuth?: boolean;
  },
): PreparedSandboxCredentials {
  const sourceEnv = opts?.sourceEnv ?? process.env;
  const env: Record<string, string> = {};
  const mounts: PreparedSandboxCredentials["mounts"] = [];
  const warnings: string[] = [];
  const tempDirs: string[] = [];

  if (provider === "playwright") {
    // Credential-free by design: zero host API keys or profile files enter Playwright sandboxes
    return { env, mounts, warnings, cleanup: () => {} };
  }

  const allowedNames = new Set([
    ...(PROVIDER_ENV_ALLOWLIST[provider] ?? []),
    ...(opts?.passEnv ?? []).map((k) => k.trim()).filter(Boolean),
  ]);

  for (const key of allowedNames) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }

  // Optional single-file auth copy for Codex (never mounts full ~/.codex directory or Keychain)
  if (provider === "codex" && opts?.allowFileAuth && !env.OPENAI_API_KEY) {
    const hostAuth = path.join(sourceEnv.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json");
    if (fs.existsSync(hostAuth)) {
      try {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-sbx-auth-"));
        fs.chmodSync(tmpDir, 0o700);
        const dest = path.join(tmpDir, "auth.json");
        fs.copyFileSync(hostAuth, dest);
        fs.chmodSync(dest, 0o400);
        tempDirs.push(tmpDir);
        mounts.push({ hostPath: tmpDir, containerPath: "/home/sdd/.codex", readOnly: true });
        env.CODEX_HOME = "/home/sdd/.codex";
      } catch (err) {
        warnings.push(`Could not stage Codex auth.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (Object.keys(env).length === 0 && mounts.length === 0 && provider !== "generic") {
    warnings.push(
      `No API-key environment variable found for sandboxed '${provider}' worker (expected one of: ${PROVIDER_ENV_ALLOWLIST[provider].join(", ")}). OS Keychain / interactive browser OAuth sessions cannot be mounted inside containers.`,
    );
  }

  const cleanup = () => {
    for (const dir of tempDirs) {
      try {
        for (const f of fs.readdirSync(dir)) {
          const full = path.join(dir, f);
          try {
            fs.chmodSync(full, 0o600);
            fs.writeFileSync(full, "", "utf8");
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  };

  return { env, mounts, warnings, cleanup };
}
