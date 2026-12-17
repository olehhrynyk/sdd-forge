import fs from "node:fs";
import path from "node:path";
import { classifyInputPath, type InputCategory } from "./inputs-manifest.ts";
import { scanContentForSecrets, scanDirectorySecretsWithGitleaks } from "./secret-scanner.ts";
import type { InputsHygieneConfig } from "./types.ts";

export interface InputsHygieneFinding {
  rule: string;
  severity: "error" | "warning";
  file: string;
  line?: number;
  message: string;
}

export interface InputsHygieneResult {
  ok: boolean;
  secretEngine: "gitleaks+builtin" | "builtin";
  filesChecked: number;
  errors: InputsHygieneFinding[];
  warnings: InputsHygieneFinding[];
}

const DEFAULT_MAX_FILE_BYTES = 1_048_576; // 1 MB
const DEFAULT_CATEGORY_MAX_BYTES: Partial<Record<InputCategory, number>> = {
  samples: 256 * 1024, // 256 KB
  evals: 512 * 1024, // 512 KB
};
const DEFAULT_BLOCKED_EXTENSIONS = new Set([
  ".parquet",
  ".xlsx",
  ".xls",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".zip",
  ".gz",
  ".tar",
  ".tgz",
  ".7z",
  ".rar",
  ".pdf",
]);

const SYNTHETIC_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "test.local",
  "localhost",
  "company.internal",
  "invalid",
]);

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const ENV_PLACEHOLDER_RE = /^\$\{[A-Z][A-Z0-9_]*\}$/;
const FORBIDDEN_CREDENTIAL_KEYS = new Set([
  "password",
  "passwd",
  "secret",
  "client_secret",
  "token",
  "access_token",
  "api_key",
  "apikey",
  "dsn",
  "connection_string",
  "private_key",
]);

const EMAIL_RE = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const SSN_RE = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/;
const PHONE_RE = /(?<!\d)(?:\+1[-.\s]?)?(?:\(?[2-9]\d{2}\)?[-.\s]?)(?!555)[2-9]\d{2}[-.\s]?\d{4}(?!\d)/;
const CARD_CANDIDATE_RE = /\b(?:\d[ -]*?){13,19}\b/g;

function passesLuhn(digitsOnly: string): boolean {
  if (digitsOnly.length < 13 || digitsOnly.length > 19) return false;
  // Reject trivial synthetic sequences like 0000... or 1111...
  if (/^(\d)\1+$/.test(digitsOnly)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digitsOnly.length - 1; i >= 0; i--) {
    let n = Number(digitsOnly[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function isAllowedPiiPath(relPath: string, allowList: string[] | undefined): boolean {
  if (!allowList || allowList.length === 0) return false;
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return allowList.some((entry) => {
    const e = entry.replaceAll("\\", "/").replace(/^\.\//, "");
    return norm === e || norm.startsWith(e.endsWith("/") ? e : `${e}/`);
  });
}

function auditYamlCredentialNodes(
  node: unknown,
  relPath: string,
  keyPath: string,
  findings: InputsHygieneFinding[],
) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      auditYamlCredentialNodes(node[i], relPath, `${keyPath}[${i}]`, findings);
    }
    return;
  }

  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const fullKey = keyPath ? `${keyPath}.${k}` : k;
    const lowerKey = k.toLowerCase();

    if (lowerKey.endsWith("_env") && typeof v === "string" && v.trim().length > 0) {
      if (!ENV_VAR_NAME_RE.test(v.trim())) {
        findings.push({
          rule: "inputs-env-var-only",
          severity: "error",
          file: relPath,
          message: `Key '${fullKey}' must be an uppercase env-var identifier (e.g. WAREHOUSE_RO_DSN), not a literal value (redacted).`,
        });
      }
      continue;
    }

    if (FORBIDDEN_CREDENTIAL_KEYS.has(lowerKey) && typeof v === "string" && v.trim().length > 0) {
      const trimmed = v.trim();
      if (!ENV_PLACEHOLDER_RE.test(trimmed)) {
        findings.push({
          rule: "inputs-inline-credential",
          severity: "error",
          file: relPath,
          message: `Key '${fullKey}' contains a literal credential/DSN value (redacted); use an '*_env' reference or '\${ENV_VAR}' placeholder instead.`,
        });
      }
      continue;
    }

    auditYamlCredentialNodes(v, relPath, fullKey, findings);
  }
}

/**
 * Checks a single `inputs/**` file from an in-memory Buffer (supports both worktree scans and Git index blob scans).
 * Strict guarantee: NEVER echoes raw PII or secret values in returned finding messages.
 */
export function checkInputFileBlob(
  relPosixPath: string,
  contentBytes: Uint8Array,
  config?: InputsHygieneConfig,
): InputsHygieneFinding[] {
  if (config?.enabled === false) return [];
  const findings: InputsHygieneFinding[] = [];
  const norm = relPosixPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const ext = path.extname(norm).toLowerCase();
  const category = classifyInputPath(norm);

  const blockedExts = config?.blocked_extensions
    ? new Set(config.blocked_extensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
    : DEFAULT_BLOCKED_EXTENSIONS;

  // 1. Disallowed binary / raw data archive guard
  if (ext && blockedExts.has(ext)) {
    findings.push({
      rule: "inputs-blocked-binary",
      severity: "error",
      file: norm,
      message: `Disallowed binary/raw data artifact '${ext}' under inputs/; wire read-only live data sources via .sdd/tools.yaml instead of committing raw blobs.`,
    });
  }

  // 2. Category-specific size cap guard
  const maxBytes =
    config?.category_max_bytes?.[category] ??
    DEFAULT_CATEGORY_MAX_BYTES[category] ??
    config?.max_file_bytes ??
    DEFAULT_MAX_FILE_BYTES;
  if (contentBytes.byteLength > maxBytes) {
    findings.push({
      rule: "inputs-file-too-large",
      severity: "error",
      file: norm,
      message: `File size (${contentBytes.byteLength} bytes) exceeds inputs/ cap for category '${category}' (${maxBytes} bytes). Keep inputs/ compact and pointer-first.`,
    });
  }

  // Skip text decoding if file is clearly binary (NUL byte in first 4KB)
  const probeLen = Math.min(contentBytes.byteLength, 4096);
  let hasNul = false;
  for (let i = 0; i < probeLen; i++) {
    if (contentBytes[i] === 0) {
      hasNul = true;
      break;
    }
  }
  if (hasNul) return findings;

  const text = new TextDecoder("utf-8", { fatal: false }).decode(contentBytes);

  // 3. Compose existing secret scanner (zero regex duplication)
  for (const sec of scanContentForSecrets(norm, text)) {
    findings.push({
      rule: `inputs-secret:${sec.rule}`,
      severity: "error",
      file: norm,
      line: sec.line,
      message: sec.message,
    });
  }

  // 4. Env-only credential guard on YAML manifests (inputs/onboard.yaml, inputs/sources.yaml, etc.)
  if (ext === ".yaml" || ext === ".yml") {
    try {
      const parsed = Bun.YAML.parse(text);
      auditYamlCredentialNodes(parsed, norm, "", findings);
    } catch {
      // Invalid YAML is reported by schema/manifest validators elsewhere
    }
  }

  // 5. Raw PII guard on inputs/samples/** and inputs/evals/**
  if ((category === "samples" || category === "evals") && !isAllowedPiiPath(norm, config?.allow_pii_paths)) {
    const piiSeverity: "error" | "warning" = config?.pii_mode === "warn" ? "warning" : "error";
    const lines = text.split(/\r?\n/);

    let reportedEmail = false;
    let reportedSsn = false;
    let reportedCard = false;
    let reportedPhone = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNum = i + 1;

      if (!reportedEmail) {
        EMAIL_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = EMAIL_RE.exec(line)) !== null) {
          const domain = m[2].toLowerCase();
          if (!SYNTHETIC_EMAIL_DOMAINS.has(domain) && !domain.endsWith(".example.com") && !domain.endsWith(".internal")) {
            findings.push({
              rule: "inputs-raw-pii-email",
              severity: piiSeverity,
              file: norm,
              line: lineNum,
              message: `Non-synthetic email address detected in ${category}/ fixture (redacted); use RFC 2606 '@example.com' synthetic addresses instead.`,
            });
            reportedEmail = true;
            break;
          }
        }
      }

      if (!reportedSsn && SSN_RE.test(line)) {
        findings.push({
          rule: "inputs-raw-pii-ssn",
          severity: piiSeverity,
          file: norm,
          line: lineNum,
          message: `Possible US SSN detected in ${category}/ fixture (redacted); replace with anonymized/synthetic tokens.`,
        });
        reportedSsn = true;
      }

      if (!reportedCard) {
        CARD_CANDIDATE_RE.lastIndex = 0;
        let cm: RegExpExecArray | null;
        while ((cm = CARD_CANDIDATE_RE.exec(line)) !== null) {
          const digits = cm[0].replace(/[^0-9]/g, "");
          // Guard against ISO timestamps or synthetic 1234... sequences
          if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
            findings.push({
              rule: "inputs-raw-pii-card",
              severity: piiSeverity,
              file: norm,
              line: lineNum,
              message: `Luhn-valid payment card number detected in ${category}/ fixture (redacted); replace with synthetic non-Luhn test data.`,
            });
            reportedCard = true;
            break;
          }
        }
      }

      if (!reportedPhone && PHONE_RE.test(line)) {
        findings.push({
          rule: "inputs-raw-pii-phone",
          severity: "warning",
          file: norm,
          line: lineNum,
          message: `Possible non-synthetic phone number detected in ${category}/ fixture (redacted); prefer '555-01xx' synthetic numbers.`,
        });
        reportedPhone = true;
      }
    }
  }

  return findings;
}

/**
 * Deterministic $0.00 hygiene audit over all files under `<rootDir>/inputs/**`.
 */
export function checkInputsHygiene(
  rootDir: string,
  config?: InputsHygieneConfig,
): InputsHygieneResult {
  if (config?.enabled === false) {
    return { ok: true, secretEngine: "builtin", filesChecked: 0, errors: [], warnings: [] };
  }

  const resolvedRoot = path.resolve(rootDir);
  const inputsDir = path.join(resolvedRoot, "inputs");
  if (!fs.existsSync(inputsDir)) {
    return { ok: true, secretEngine: "builtin", filesChecked: 0, errors: [], warnings: [] };
  }

  const realInputsRoot = fs.realpathSync(inputsDir);
  const errors: InputsHygieneFinding[] = [];
  const warnings: InputsHygieneFinding[] = [];
  let filesChecked = 0;

  // Tool-first secret scan via gitleaks (--no-git --redact) when available on PATH
  const gl = scanDirectorySecretsWithGitleaks(inputsDir, { configRootDir: resolvedRoot });
  for (const f of gl.findings) {
    errors.push({
      rule: "inputs-secret:gitleaks",
      severity: "error",
      file: f.file,
      line: f.line,
      message: f.message,
    });
  }

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(resolvedRoot, full).replaceAll(path.sep, "/");

      if (ent.isSymbolicLink()) {
        try {
          const realTarget = fs.realpathSync(full);
          const relFromRoot = path.relative(realInputsRoot, realTarget);
          if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
            errors.push({
              rule: "inputs-symlink-escape",
              severity: "error",
              file: rel,
              message: "Symlink inside inputs/ points outside the inputs/ directory and is blocked.",
            });
            continue;
          }
          const st = fs.statSync(realTarget);
          if (st.isDirectory()) walk(realTarget);
          else if (st.isFile()) {
            filesChecked++;
            const findings = checkInputFileBlob(rel, fs.readFileSync(realTarget), config);
            for (const f of findings) (f.severity === "error" ? errors : warnings).push(f);
          }
        } catch {
          errors.push({
            rule: "inputs-broken-symlink",
            severity: "error",
            file: rel,
            message: "Broken symlink inside inputs/.",
          });
        }
        continue;
      }

      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        filesChecked++;
        const findings = checkInputFileBlob(rel, fs.readFileSync(full), config);
        for (const f of findings) (f.severity === "error" ? errors : warnings).push(f);
      }
    }
  };

  walk(inputsDir);
  return {
    ok: errors.length === 0,
    secretEngine: gl.ran ? "gitleaks+builtin" : "builtin",
    filesChecked,
    errors,
    warnings,
  };
}
