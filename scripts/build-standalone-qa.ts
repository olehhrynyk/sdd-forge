#!/usr/bin/env bun
/**
 * Reproducible zero-dependency standalone skill-bundle builder & conformance checker (IMP-022).
 *
 * Uses Bun's built-in `Bun.build({ target: "bun" })` to bundle single-source-of-truth TypeScript
 * entrypoints into self-contained single-file scripts inside `skills/standalone/black-box-qa/scripts/`:
 *   - `src/qa-cli.ts` -> `skills/standalone/black-box-qa/scripts/qa.js`
 *   - `scripts/mcp/qa-findings-mcp.ts` -> `skills/standalone/black-box-qa/scripts/qa-findings-mcp.js`
 *
 * Conformance checks enforced on every build and `--check`:
 *   - Zero external npm imports (only built-in `node:*` and `bun:*` specifiers allowed)
 *   - Zero relative parent (`..`) escape imports
 *   - Zero absolute machine/repo source paths leaked into generated code
 *   - Zero inline or external source-map leakage
 *   - Byte-for-byte SHA-256 parity between committed artifacts and fresh build in `--check` mode
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";

export interface StandaloneBundleEntry {
  source: string;
  outName: string;
}

export const STANDALONE_QA_BUNDLE_DIR = "skills/standalone/black-box-qa";
export const STANDALONE_QA_ENTRIES: StandaloneBundleEntry[] = [
  { source: "src/qa-cli.ts", outName: "qa.js" },
  { source: "scripts/mcp/qa-findings-mcp.ts", outName: "qa-findings-mcp.js" },
];

export interface BundleConformanceResult {
  ok: boolean;
  errors: string[];
  files: Array<{ outName: string; bytes: number; sha256: string }>;
}

const IMPORT_FROM_RE = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

const NODE_BUILTINS = new Set(builtinModules);

function auditGeneratedBundleText(text: string, outName: string, repoRoot: string): string[] {
  const errors: string[] = [];

  const checkSpecifier = (spec: string) => {
    if (spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun") return;
    if (NODE_BUILTINS.has(spec)) return;
    errors.push(`${outName}: forbidden non-builtin import specifier '${spec}' (must be self-contained with only Node/Bun builtins)`);
  };

  for (const re of [IMPORT_FROM_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      checkSpecifier(m[1]);
    }
  }

  if (/sourceMappingURL=/i.test(text)) {
    errors.push(`${outName}: source map reference leaked into standalone bundle`);
  }

  const normRoot = path.resolve(repoRoot).replaceAll("\\", "/");
  if (normRoot.length > 3 && text.replaceAll("\\", "/").includes(normRoot)) {
    errors.push(`${outName}: absolute repository path '${normRoot}' leaked into standalone bundle`);
  }

  // Exclude the top comment header line (`Rebuild & verify with: bun run qa:bundle...`) when scanning for SDD-only runtime hints
  const bodyWithoutHeader = text.replace(/^(?:#!.*\n|\/\/.*\n)+/, "");
  if (/\bbun run (?:qa|reconcile)\b/.test(bodyWithoutHeader)) {
    errors.push(`${outName}: SDD-Forge-only CLI hint ('bun run qa' / 'bun run reconcile') leaked into standalone bundle`);
  }

  return errors;
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeBundledOutput(rawText: string, repoRoot: string): string {
  // Strip any leading duplicate shebangs and ensure exactly one clean `#!/usr/bin/env bun` header
  const stripped = rawText.replace(/^(?:#!\/usr\/bin\/env bun\r?\n)+/g, "");
  // Strip Bun's debug path comments (`// src/...` or absolute paths) if any leaked
  const normRoot = path.resolve(repoRoot).replaceAll("\\", "/");
  const safe = stripped
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith("// ") && line.replaceAll("\\", "/").includes(normRoot) ? "// [bundled]" : line))
    .join("\n");
  const header = `#!/usr/bin/env bun\n// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.\n// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check\n`;
  return `${header}${safe.endsWith("\n") ? safe : `${safe}\n`}`;
}

export async function buildOrCheckStandaloneQaBundle(opts: {
  repoRoot: string;
  checkOnly?: boolean;
  bundleDir?: string;
}): Promise<BundleConformanceResult> {
  const repoRoot = path.resolve(opts.repoRoot);
  const bundleDir = path.resolve(repoRoot, opts.bundleDir ?? STANDALONE_QA_BUNDLE_DIR);
  const scriptsDir = path.join(bundleDir, "scripts");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-qa-bundle-"));
  const errors: string[] = [];
  const files: Array<{ outName: string; bytes: number; sha256: string }> = [];

  try {
    for (const entry of STANDALONE_QA_ENTRIES) {
      const srcAbs = path.join(repoRoot, entry.source);
      if (!fs.existsSync(srcAbs)) {
        errors.push(`Missing source entrypoint '${entry.source}'`);
        continue;
      }

      const buildRes = await Bun.build({
        entrypoints: [srcAbs],
        outdir: tmpDir,
        naming: entry.outName,
        target: "bun",
        format: "esm",
        sourcemap: "none",
        minify: false,
      });

      if (!buildRes.success) {
        const msgs = buildRes.logs.map((l) => l.message).join("; ");
        errors.push(`Bun.build failed for '${entry.source}': ${msgs}`);
        continue;
      }

      const builtAbs = path.join(tmpDir, entry.outName);
      const rawText = fs.readFileSync(builtAbs, "utf8");
      const finalText = normalizeBundledOutput(rawText, repoRoot);

      errors.push(...auditGeneratedBundleText(finalText, entry.outName, repoRoot));
      const digest = sha256(finalText);
      files.push({
        outName: entry.outName,
        bytes: Buffer.byteLength(finalText, "utf8"),
        sha256: digest,
      });

      const targetAbs = path.join(scriptsDir, entry.outName);
      if (opts.checkOnly) {
        if (!fs.existsSync(targetAbs)) {
          errors.push(`Missing generated standalone script '${path.relative(repoRoot, targetAbs)}'. Run 'bun run qa:bundle'.`);
        } else {
          const onDisk = fs.readFileSync(targetAbs, "utf8");
          const diskDigest = sha256(onDisk);
          if (diskDigest !== digest) {
            errors.push(
              `Stale or modified standalone script '${path.relative(repoRoot, targetAbs)}' (disk=${diskDigest.slice(0, 12)}, expected=${digest.slice(0, 12)}). Run 'bun run qa:bundle'.`,
            );
          }
        }
      } else {
        fs.mkdirSync(scriptsDir, { recursive: true });
        fs.writeFileSync(targetAbs, finalText, { encoding: "utf8", mode: 0o755 });
      }
    }

    // Ensure standalone skill folder ships its own LICENSE matching root LICENSE (MIT)
    const rootLicenseAbs = path.join(repoRoot, "LICENSE");
    const bundleLicenseAbs = path.join(bundleDir, "LICENSE");
    if (fs.existsSync(rootLicenseAbs)) {
      const rootLicenseText = fs.readFileSync(rootLicenseAbs, "utf8");
      if (opts.checkOnly) {
        if (!fs.existsSync(bundleLicenseAbs)) {
          errors.push(`Missing '${path.relative(repoRoot, bundleLicenseAbs)}'. Run 'bun run qa:bundle'.`);
        } else if (fs.readFileSync(bundleLicenseAbs, "utf8") !== rootLicenseText) {
          errors.push(`Standalone '${path.relative(repoRoot, bundleLicenseAbs)}' does not match root LICENSE. Run 'bun run qa:bundle'.`);
        }
      } else {
        fs.mkdirSync(bundleDir, { recursive: true });
        fs.writeFileSync(bundleLicenseAbs, rootLicenseText, "utf8");
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    ok: errors.length === 0,
    errors,
    files,
  };
}

if (import.meta.main) {
  const checkOnly = process.argv.includes("--check");
  const repoRoot = path.resolve(import.meta.dir, "..");
  buildOrCheckStandaloneQaBundle({ repoRoot, checkOnly }).then(
    (res) => {
      if (!res.ok) {
        console.error(`FAIL: Standalone black-box-qa bundle ${checkOnly ? "check" : "build"} failed:`);
        for (const err of res.errors) console.error(`  - ${err}`);
        process.exit(1);
      }
      const summary = res.files.map((f) => `${f.outName} (${f.bytes}B, sha256=${f.sha256.slice(0, 12)})`).join(", ");
      console.log(
        `PASS: Standalone black-box-qa bundle ${checkOnly ? "up to date & conformant" : "built cleanly"}: ${summary}`,
      );
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
