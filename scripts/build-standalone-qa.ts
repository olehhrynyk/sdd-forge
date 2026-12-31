#!/usr/bin/env bun
/**
 * Reproducible zero-dependency standalone skill-bundle builder & conformance checker (IMP-022).
 *
 * Uses Bun's built-in `Bun.build` to bundle single-source-of-truth TypeScript entrypoints into
 * self-contained single-file scripts inside `skills/standalone/<skill>/scripts/`:
 *   - `src/qa-cli.ts` -> `black-box-qa/scripts/qa.js`
 *   - `scripts/mcp/qa-findings-mcp.ts` -> `black-box-qa/scripts/qa-findings-mcp.js`
 *   - `src/data-product/cli.ts` -> `data-product/scripts/data-product.mjs`, which runs on Node as well as Bun
 *   - `src/spend/standalone-cli.ts` -> `agent-cost/scripts/cost.js`
 *   - `src/reconcile/standalone-cli.ts` -> `data-reconcile/scripts/reconcile.js`
 *   - `src/observe-standalone-cli.ts` -> `agent-observe/scripts/observe.js`
 *
 * Conformance checks enforced on every build and `--check`:
 *   - Zero external npm imports (only built-in `node:*` specifiers, and `bun:*` in scripts for Bun)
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
  /** `node` scripts may not use anything of Bun. They run on both. */
  target: "bun" | "node";
}

export const STANDALONE_QA_BUNDLE_DIR = "skills/standalone/black-box-qa";
export const STANDALONE_QA_ENTRIES: StandaloneBundleEntry[] = [
  { source: "src/qa-cli.ts", outName: "qa.js", target: "bun" },
  { source: "scripts/mcp/qa-findings-mcp.ts", outName: "qa-findings-mcp.js", target: "bun" },
];
export const STANDALONE_DATA_PRODUCT_DIR = "skills/standalone/data-product";
/** `.mjs`, because Node reads a `.js` file outside a package as CommonJS. */
export const STANDALONE_DATA_PRODUCT_ENTRIES: StandaloneBundleEntry[] = [
  { source: "src/data-product/cli.ts", outName: "data-product.mjs", target: "node" },
];
export const STANDALONE_DATA_PRODUCT_COPIES = [
  { from: "schemas/official/LICENSE", to: "licenses/Apache-2.0.txt" },
  { from: "schemas/official/NOTICE", to: "licenses/NOTICE" },
  { from: "skills/packs/open-data-product/skills/sdd-odps-author/move-from-odpi.md", to: "references/move-from-odpi.md" },
  ...["product.odps.yaml", "contract.odcs.yaml", "data-product-policy.yaml"].map((file) => ({
    from: `skills/packs/open-data-product/templates/${file}`,
    to: `templates/${file}`,
  })),
];
export const STANDALONE_AGENT_OBSERVE_DIR = "skills/standalone/agent-observe";
export const STANDALONE_AGENT_OBSERVE_ENTRIES: StandaloneBundleEntry[] = [{ source: "src/observe-standalone-cli.ts", outName: "observe.js", target: "bun" }];
export const STANDALONE_DATA_RECONCILE_DIR = "skills/standalone/data-reconcile";
export const STANDALONE_DATA_RECONCILE_ENTRIES: StandaloneBundleEntry[] = [{ source: "src/reconcile/standalone-cli.ts", outName: "reconcile.js", target: "bun" }];
export const STANDALONE_DATA_RECONCILE_COPIES = ["schemas/reconcile.schema.json", "schemas/reconcile-runs.schema.json"].map((file) => ({ from: file, to: file }));
/** Every skill that works outside of SDD Forge. */
export const STANDALONE_BUNDLES: Array<{ dir: string; entries: StandaloneBundleEntry[]; copies?: Array<{ from: string; to: string }> }> = [
  { dir: STANDALONE_QA_BUNDLE_DIR, entries: STANDALONE_QA_ENTRIES },
  { dir: STANDALONE_DATA_PRODUCT_DIR, entries: STANDALONE_DATA_PRODUCT_ENTRIES, copies: STANDALONE_DATA_PRODUCT_COPIES },
  { dir: "skills/standalone/agent-cost", entries: [{ source: "src/spend/standalone-cli.ts", outName: "cost.js", target: "bun" }] },
  { dir: STANDALONE_DATA_RECONCILE_DIR, entries: STANDALONE_DATA_RECONCILE_ENTRIES, copies: STANDALONE_DATA_RECONCILE_COPIES },
  { dir: STANDALONE_AGENT_OBSERVE_DIR, entries: STANDALONE_AGENT_OBSERVE_ENTRIES },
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

/**
 * Computes a deterministic SHA-256 over the full local TypeScript/JS import graph of `entryRel`,
 * independent of OS path separators, CRLF/LF, or Bun compiler version.
 */
export function computeSourceGraphSha256(repoRoot: string, entryRel: string): string {
  const absRoot = path.resolve(repoRoot);
  const visited = new Map<string, string>();
  const queue: string[] = [path.resolve(absRoot, entryRel)];

  while (queue.length > 0) {
    const abs = queue.pop()!;
    const rel = path.relative(absRoot, abs).replaceAll("\\", "/");
    if (visited.has(rel) || !fs.existsSync(abs)) continue;
    const raw = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
    visited.set(rel, raw);

    for (const re of [IMPORT_FROM_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(raw)) !== null) {
        const spec = m[1];
        if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
        const base = path.resolve(path.dirname(abs), spec);
        const candidates = [base, `${base}.ts`, `${base}.js`, path.join(base, "index.ts"), path.join(base, "index.js")];
        const hit = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
        if (hit) queue.push(hit);
      }
    }
  }

  const hash = crypto.createHash("sha256");
  for (const rel of [...visited.keys()].sort()) {
    hash.update(rel, "utf8");
    hash.update("\0", "utf8");
    hash.update(visited.get(rel)!, "utf8");
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

function parseBundleHeader(text: string): {
  sourceSha256?: string;
  bodySha256?: string;
  bunVersion?: string;
  body: string;
} {
  const lines = text.split(/\r?\n/);
  let idx = 0;
  let sourceSha256: string | undefined;
  let bodySha256: string | undefined;
  let bunVersion: string | undefined;
  while (idx < Math.min(lines.length, 10)) {
    const line = lines[idx];
    const sm = line.match(/^\/\/ source-sha256:\s*([a-f0-9]{64})$/);
    if (sm) sourceSha256 = sm[1];
    const bm = line.match(/^\/\/ body-sha256:\s*([a-f0-9]{64})$/);
    if (bm) bodySha256 = bm[1];
    const vm = line.match(/^\/\/ bun-version:\s*([^\s]+)$/);
    if (vm) {
      bunVersion = vm[1];
      idx++;
      break;
    }
    idx++;
  }
  const body = lines.slice(idx).join("\n");
  return { sourceSha256, bodySha256, bunVersion, body };
}

function auditGeneratedBundleText(text: string, { outName, target }: StandaloneBundleEntry, repoRoot: string): string[] {
  const errors: string[] = [];

  const checkSpecifier = (spec: string) => {
    if (spec.startsWith("node:")) return;
    if (target === "bun" && (spec.startsWith("bun:") || spec === "bun")) return;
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
  if (target === "node" && /(?<![\w.$'"`])Bun\s*\./.test(bodyWithoutHeader)) {
    errors.push(`${outName}: uses the Bun API, but must run on Node`);
  }
  if (/\bbun run (?:qa|reconcile|observe)\b/.test(bodyWithoutHeader)) {
    errors.push(`${outName}: SDD-Forge-only CLI hint ('bun run qa' / 'bun run reconcile' / 'bun run observe') leaked into standalone bundle`);
  }

  return errors;
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeBundledOutput(rawText: string, repoRoot: string, sourceSha256: string, target: StandaloneBundleEntry["target"]): string {
  // Strip any leading duplicate shebangs and ensure exactly one clean shebang
  const stripped = rawText.replace(/^(?:#!\/usr\/bin\/env (?:bun|node)\r?\n)+/g, "");
  // Strip Bun's debug path comments (`// src/...` or absolute paths) if any leaked
  const normRoot = path.resolve(repoRoot).replaceAll("\\", "/");
  const safe = stripped
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith("// ") && line.replaceAll("\\", "/").includes(normRoot) ? "// [bundled]" : line))
    .join("\n");
  const body = safe.endsWith("\n") ? safe : `${safe}\n`;
  const bodyDigest = sha256(body);
  const header = [
    `#!/usr/bin/env ${target}`,
    `// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.`,
    `// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check`,
    `// source-sha256: ${sourceSha256}`,
    `// body-sha256: ${bodyDigest}`,
    `// bun-version: ${Bun.version}`,
    ``,
  ].join("\n");
  return `${header}${body}`;
}

export async function buildOrCheckStandaloneQaBundle(opts: {
  repoRoot: string;
  checkOnly?: boolean;
  bundleDir?: string;
  entries?: StandaloneBundleEntry[];
  copies?: Array<{ from: string; to: string }>;
}): Promise<BundleConformanceResult> {
  const repoRoot = path.resolve(opts.repoRoot);
  const bundleDir = path.resolve(repoRoot, opts.bundleDir ?? STANDALONE_QA_BUNDLE_DIR);
  const scriptsDir = path.join(bundleDir, "scripts");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-qa-bundle-"));
  const errors: string[] = [];
  const files: Array<{ outName: string; bytes: number; sha256: string }> = [];

  try {
    for (const entry of opts.entries ?? STANDALONE_QA_ENTRIES) {
      const srcAbs = path.join(repoRoot, entry.source);
      if (!fs.existsSync(srcAbs)) {
        errors.push(`Missing source entrypoint '${entry.source}'`);
        continue;
      }

      const buildRes = await Bun.build({
        entrypoints: [srcAbs],
        outdir: tmpDir,
        naming: entry.outName,
        target: entry.target,
        format: "esm",
        sourcemap: "none",
        minify: false,
      });

      if (!buildRes.success) {
        const msgs = buildRes.logs.map((l) => l.message).join("; ");
        errors.push(`Bun.build failed for '${entry.source}': ${msgs}`);
        continue;
      }

      const sourceDigest = computeSourceGraphSha256(repoRoot, entry.source);
      const builtAbs = path.join(tmpDir, entry.outName);
      const rawText = fs.readFileSync(builtAbs, "utf8");
      const finalText = normalizeBundledOutput(rawText, repoRoot, sourceDigest, entry.target);

      errors.push(...auditGeneratedBundleText(finalText, entry, repoRoot));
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
          errors.push(...auditGeneratedBundleText(onDisk, entry, repoRoot));
          const parsedHeader = parseBundleHeader(onDisk);
          const actualBodyDigest = sha256(parsedHeader.body);
          if (!parsedHeader.sourceSha256 || parsedHeader.sourceSha256 !== sourceDigest) {
            errors.push(
              `Stale standalone script '${path.relative(repoRoot, targetAbs)}': TypeScript sources changed (bundle=${(parsedHeader.sourceSha256 ?? "missing").slice(0, 12)}, current=${sourceDigest.slice(0, 12)}). Run 'bun run qa:bundle'.`,
            );
          } else if (!parsedHeader.bodySha256 || parsedHeader.bodySha256 !== actualBodyDigest) {
            errors.push(
              `Stale or modified standalone script '${path.relative(repoRoot, targetAbs)}': hand-edit or body tamper detected (header=${(parsedHeader.bodySha256 ?? "missing").slice(0, 12)}, body=${actualBodyDigest.slice(0, 12)}). Run 'bun run qa:bundle'.`,
            );
          } else if (parsedHeader.bunVersion === Bun.version) {
            // Same Bun version: also enforce exact byte-for-byte output parity
            const diskDigest = sha256(onDisk);
            if (diskDigest !== digest) {
              errors.push(
                `Stale or modified standalone script '${path.relative(repoRoot, targetAbs)}' (disk=${diskDigest.slice(0, 12)}, expected=${digest.slice(0, 12)}). Run 'bun run qa:bundle'.`,
              );
            }
          }
        }
      } else {
        fs.mkdirSync(scriptsDir, { recursive: true });
        fs.writeFileSync(targetAbs, finalText, { encoding: "utf8", mode: 0o755 });
      }
    }

    // Files with their source elsewhere in this repository, first of all the LICENSE
    for (const { from, to } of [{ from: "LICENSE", to: "LICENSE" }, ...(opts.copies ?? [])]) {
      const source = path.join(repoRoot, from);
      const target = path.join(bundleDir, to);
      const relative = path.relative(repoRoot, target);
      if (!fs.existsSync(source)) {
        if (from !== "LICENSE") errors.push(`Missing source file '${from}'`);
        continue;
      }
      const content = fs.readFileSync(source, "utf8");
      if (opts.checkOnly) {
        if (!fs.existsSync(target)) errors.push(`Missing '${relative}'. Run 'bun run qa:bundle'.`);
        else if (fs.readFileSync(target, "utf8") !== content) errors.push(`Standalone '${relative}' does not match ${from === "LICENSE" ? "root LICENSE" : from}. Run 'bun run qa:bundle'.`);
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf8");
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
  for (const { dir, ...bundle } of STANDALONE_BUNDLES) {
    const name = path.basename(dir);
    const res = await buildOrCheckStandaloneQaBundle({ repoRoot, checkOnly, bundleDir: dir, ...bundle });
    if (!res.ok) {
      console.error(`FAIL: Standalone ${name} bundle ${checkOnly ? "check" : "build"} failed:`);
      for (const err of res.errors) console.error(`  - ${err}`);
      process.exitCode = 1;
      continue;
    }
    const summary = res.files.map((f) => `${f.outName} (${f.bytes}B, sha256=${f.sha256.slice(0, 12)})`).join(", ");
    console.log(`PASS: Standalone ${name} bundle ${checkOnly ? "up to date & conformant" : "built cleanly"}: ${summary}`);
  }
}
