import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunError } from "../factory/problems.ts";
import { reservedResolverEnv } from "../goal/resolver-registry.ts";

// --- Variables that nobody may pass on ----------------------------------------------------------------------------------

export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
/** What a name that ends in `_URL`, `_USER` and the like is about when its value gives access to something. */
const SERVICE = "DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|AMQP|RABBITMQ|KAFKA|SMTP|MAIL|SENTRY|ELASTIC|CLICKHOUSE|SNOWFLAKE|DATADOG|STRIPE|TWILIO|SLACK|DISCORD|WEBHOOK|REGISTRY|NPM|YARN|PNPM|PYPI|CARGO|DOCKER|KUBE|SSH|TLS|SSL|CERT|KEY|DSN|CONNECTION_?STRING|NETRC|VAULT|KMS|SIGNING";
const SECRET_ENV_RES = [
  /SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|BEARER|^AWS_|^GITHUB_|^GH_|^GITLAB_|^OPENAI_|^ANTHROPIC_|^GEMINI_|^GOOGLE_API/i,
  // Broad cloud/CI/key patterns that must never be forwarded from the host into containers
  /(?:^|_)(?:KEY|JWT|OIDC|PRIVATE|CERT|PEM|SA_KEY|STORAGE_KEY|SIGNING|MASTER_KEY|ENCRYPTION)(?:_|$)/i,
  /^(?:AZURE_|GCP_|GOOGLE_|CI_|BITBUCKET_|BUILDKITE_|CIRCLE_|TRAVIS_|VERCEL_|NETLIFY_|CLOUDFLARE_|DIGITALOCEAN_|FLY_|HEROKU_|RAILWAY_|RENDER_|SUPABASE_|FIREBASE_|STRIPE_|TWILIO_|SENDGRID_|DATADOG_|SENTRY_|VAULT_|TF_VAR_|PULUMI_|KUBE|NPM_|PIP_|CARGO_|GEM_|PYPI_|HF_|HUGGINGFACE_|REPLICATE_|COHERE_|MISTRAL_|GROQ_|DEEPSEEK_|OPENROUTER_)/i,
  // With words in between, as in `REDIS_CACHE_URL`
  new RegExp(`(?:${SERVICE})(?:_[A-Z0-9]+)*_(?:URL|URI|DSN|PASS|PWD|USER|CRED|KEY|CERT|AUTH|COOKIE|SESSION|TOKEN|SECRET)`, "i"),
  /CONNECTION_?STRING|(?:^|_)DSN$/i,
  /^(?:DATABASE_URL|REDIS_URL|MONGO_URL|MONGODB_URI|POSTGRES_URL|POSTGRESQL_URL|MYSQL_URL|AMQP_URL|PGPASSWORD|PGPASSFILE|NETRC|SSH_AUTH_SOCK|DOCKER_CONFIG|KUBECONFIG|NPM_TOKEN)$/i,
];
/** Non-secret locale/color/CI flags safe to inherit from the host without explicit host allowlisting. */
export const SAFE_HOST_INHERITABLE_ENV: ReadonlySet<string> = new Set([
  "LANG", "LC_ALL", "TZ", "NO_COLOR", "FORCE_COLOR", "TERM", "CI",
]);
/** These decide which program runs, what it loads before its own code, where it finds its settings, or which repository git works on. */
const EXECUTION_ENV_RE = new RegExp(`^(?:${[
  "PATH|LD_.*|DYLD_.*|BASH_ENV|ENV|ZDOTDIR|FPATH|CDPATH|IFS|HOME|SHELL|TMPDIR|TEMP|TMP|XDG_.*",
  "NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|BUN_.*|NPM_CONFIG_.*|YARN_.*|PNPM_.*",
  "PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|RUBYOPT|RUBYLIB|GEM_HOME|GEM_PATH|PERL5OPT|PERL5LIB",
  "JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|GOPROXY|GOENV|GOPATH|RUSTC_WRAPPER|CARGO_HOME|CARGO_TARGET_DIR",
  "SSL_CERT_FILE|SSL_CERT_DIR|CURL_HOME|GIT_.*",
].join("|")})$`, "i");
/** For a container also: which engine a program talks to, and the way around our proxy. */
const CONTAINER_ENV_RE = /^(?:DOCKER_.*|PODMAN_.*|CONTAINERS?_.*|(?:HTTPS?|FTP|ALL|NO)_PROXY)$/i;

/** Whether a variable decides what runs, where, or through which engine or proxy, so that it can never be one with a credential. */
export const isExecutionEnv = (name: string): boolean => EXECUTION_ENV_RE.test(name) || CONTAINER_ENV_RE.test(name);

/**
 * The credentials of resolvers stay with this program, which asks the resolvers itself. Whoever wants to have one of them in a
 * container is refused: a project, a goal, the settings of an agent, and `allow_host_env` of this computer, too.
 */
export function refuseResolverEnv(names: Iterable<string>, where: string): void {
  const asked = [...names];
  if (asked.length === 0) return;
  const reserved = reservedResolverEnv();
  const taken = asked.find((name) => reserved.has(name));
  if (taken !== undefined) throw new RunError("settings", `${where}: '${taken}' holds the credentials of a resolver of this computer (auth_env in resolvers.yaml), so no container gets it.`);
}

/**
 * Also rejects any container environment VALUE that equals or contains a reserved resolver credential's host value
 * (e.g. if project `.env` expanded `FORCE_COLOR=${RESOLVER_TOKEN}` or aliased a credential into another variable name).
 */
export function refuseResolverEnvValues(
  env: Readonly<Record<string, string>>,
  where: string,
  sourceEnv: Record<string, string | undefined> = process.env,
): void {
  const entries = Object.entries(env);
  if (entries.length === 0) return;
  const reserved = reservedResolverEnv();
  if (reserved.size === 0) return;
  const secretValues: string[] = [];
  for (const secretName of reserved) {
    const val = sourceEnv[secretName];
    if (typeof val === "string" && val.length > 0) secretValues.push(val);
  }
  if (secretValues.length === 0) return;
  for (const [key, val] of entries) {
    if (!val) continue;
    for (const secret of secretValues) {
      if (val === secret || (secret.length >= 6 && val.includes(secret))) {
        throw new RunError("settings", `${where}: the value of '${key}' contains a reserved resolver credential (auth_env in resolvers.yaml), so no container gets it.`);
      }
    }
  }
}

/** Why a variable must not be given to a command of the project. Null: it may have it. */
export function forbiddenEnvReason(name: string, inContainer = false): "name" | "secret" | "execution" | null {
  if (!ENV_NAME_RE.test(name)) return "name";
  if (SECRET_ENV_RES.some((re) => re.test(name))) return "secret";
  return EXECUTION_ENV_RE.test(name) || (inContainer && CONTAINER_ENV_RE.test(name)) ? "execution" : null;
}

/**
 * For everything that the project's files want to have in a container: `pass_env`, `allow_env`, `env_values`. Throws for a name
 * that may hold a secret or change what is executed, and for a value that cannot be a line of an `--env-file`.
 */
export function validateContainedEnv(names: readonly string[], values: Readonly<Record<string, string>>, where: string): void {
  for (const name of [...names, ...Object.keys(values)]) {
    const reason = forbiddenEnvReason(name, true);
    if (reason === "name") throw new RunError("settings", `${where}: '${name}' is not a name for an environment variable.`);
    if (reason === "secret") throw new RunError("settings", `${where}: the environment variable '${name}' may hold a secret, so no container gets it from the project's settings.`);
    if (reason === "execution") throw new RunError("settings", `${where}: the environment variable '${name}' changes what is executed or how the container is confined, so it cannot be set.`);
  }
  for (const [name, value] of Object.entries(values)) assertEnvLine(name, value, where);
}

/**
 * Enforces a host-controlled allowlist for ANY environment variable inherited from the host's `process.env`
 * into a contained run (`pass_env`, verification `allow_env`, `code_node.allow_env`).
 * Blocklists alone cannot enumerate every cloud/CI credential name, so non-default variables MUST be
 * explicitly authorized by this computer's `unattended.yaml` (`sandbox.allow_host_env`) AND pass secret checks.
 */
export function validateHostEnvAllowlist(
  requestedNames: readonly string[],
  hostAllowed: readonly string[] | undefined,
  where: string,
): void {
  validateContainedEnv(requestedNames, {}, where);
  refuseResolverEnv(requestedNames, where);
  const allowed = new Set([...SAFE_HOST_INHERITABLE_ENV, ...(hostAllowed ?? []).map((n) => n.trim()).filter(Boolean)]);
  for (const name of requestedNames) {
    if (!allowed.has(name)) {
      throw new RunError(
        "settings",
        `${where}: inheriting host environment variable '${name}' is refused in contained mode unless this computer's unattended.yaml explicitly allows it in sandbox.allow_host_env.`,
      );
    }
  }
}

/** An `--env-file` has one variable on a line and no way to quote. */
export function assertEnvLine(name: string, value: string, where: string): void {
  if (typeof value !== "string" || /[\0\r\n]/.test(value)) throw new RunError("settings", `${where}: the value of the environment variable '${name}' must be a text of one line.`);
}

// --- What an agent needs to reach its model -------------------------------------------------------------------------------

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

  refuseResolverEnv(allowedNames, `The container of '${provider}'`);
  for (const key of allowedNames) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  refuseResolverEnvValues(env, "container credentials", sourceEnv);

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
