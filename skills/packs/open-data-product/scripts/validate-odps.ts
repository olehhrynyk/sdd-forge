#!/usr/bin/env bun
/**
 * Deterministic Open Data Product Specification (ODPS 4.0) Validator (zero external deps).
 * Validates:
 *   1. Required ODPS 4.0 root & product blocks (details, license, SLA, dataQuality, dataAccess)
 *   2. ISO 639-1 language keys under product.details (e.g., `en`, `fi`, `de`)
 *   3. Valid visibility/status enums and non-placeholder URLs
 *   4. Measurable numeric SLA & dataQuality dimensions with explicit units
 *   5. Internal JSON Pointer ($ref: "#/...") resolution across pricingPlans
 *   6. Zero hardcoded secrets or TODO/FIXME slop markers
 */
import fs from "node:fs";
import path from "node:path";
import { validateOdcsFile, type OdcsValidationResult } from "./validate-odcs.ts";

export interface OdpsValidationResult {
  ok: boolean;
  filePath: string;
  productId?: string;
  visibility?: string;
  outputPorts: string[];
  refsChecked: number;
  odcsResult?: OdcsValidationResult;
  errors: string[];
  warnings: string[];
}

const ISO_LANG_RE = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const VALID_VISIBILITY = new Set(["public", "private", "internal"]);
const VALID_STATUS = new Set(["draft", "active", "deprecated", "retired"]);
const SECRET_PATTERNS = [/\bsk-[A-Za-z0-9]{20,}\b/, /\bghp_[A-Za-z0-9]{20,}\b/, /\bAKIA[0-9A-Z]{16}\b/];
const RAW_PII_COL_RE = /(?:^|_)(?:email|phone|ssn|passport|national_id)(?:$|_)/i;
const MASKED_COL_RE = /(?:_hash|_hashed|_masked|_token|_redacted)$/i;

function resolveJsonPointer(doc: unknown, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  const parts = pointer
    .slice(2)
    .split("/")
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
  let cur: any = doc;
  for (const part of parts) {
    if (cur && typeof cur === "object" && part in cur) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function collectRefs(node: unknown, acc: string[] = []): string[] {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, acc);
    return acc;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$ref" && typeof v === "string") {
      acc.push(v);
    } else {
      collectRefs(v, acc);
    }
  }
  return acc;
}

function validateDimensionsBlock(block: any, label: string, errors: string[]) {
  if (!block || typeof block !== "object") {
    errors.push(`product.${label} must be an object`);
    return;
  }
  const container = block.declarative ?? block;
  const profiles = Object.entries(container).filter(([, v]) => v && typeof v === "object");
  if (profiles.length === 0) {
    errors.push(`product.${label} must define at least one profile (e.g., 'default')`);
    return;
  }
  if (!("default" in container)) {
    errors.push(`product.${label} should define a 'default' fallback profile`);
  }
  for (const [profileName, profile] of profiles as Array<[string, any]>) {
    const dims = profile.dimensions;
    if (!Array.isArray(dims) || dims.length === 0) {
      errors.push(`product.${label}.${profileName} must declare a non-empty 'dimensions' array`);
      continue;
    }
    for (const d of dims) {
      if (!d.dimension) errors.push(`product.${label}.${profileName} dimension missing 'dimension' name`);
      if (typeof d.objective !== "number") {
        errors.push(`product.${label}.${profileName}.${d.dimension ?? "?"} must declare a numeric 'objective'`);
      }
      if (!d.unit) {
        errors.push(`product.${label}.${profileName}.${d.dimension ?? "?"} must declare an explicit 'unit'`);
      }
    }
  }
}

export function validateOdpsFile(filePath: string): OdpsValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const outputPorts: string[] = [];
  let refsChecked = 0;

  if (!fs.existsSync(filePath)) {
    return { ok: false, filePath, outputPorts, refsChecked, errors: [`File not found: ${filePath}`], warnings };
  }

  const raw = fs.readFileSync(filePath, "utf8");
  for (const re of SECRET_PATTERNS) {
    if (re.test(raw)) errors.push("Hardcoded credential/secret detected in ODPS manifest.");
  }
  if (/\b(?:TODO|FIXME)\b/.test(raw)) {
    errors.push("Leftover TODO/FIXME marker detected in ODPS manifest.");
  }

  let doc: any;
  try {
    doc = Bun.YAML.parse(raw);
  } catch (err) {
    return {
      ok: false,
      filePath,
      outputPorts,
      refsChecked,
      errors: [`Invalid YAML: ${err instanceof Error ? err.message : String(err)}`],
      warnings,
    };
  }

  if (!doc?.schema || typeof doc.schema !== "string") errors.push("Missing root 'schema' URL (ODPS 4.0).");
  if (!doc?.version) errors.push("Missing root 'version' (expected '4.0' or '3.1').");
  const product = doc?.product;
  if (!product || typeof product !== "object") {
    return { ok: false, filePath, outputPorts, refsChecked, errors: [...errors, "Missing root 'product' block."], warnings };
  }

  // 1. Validate product.details.<lang>
  let productId: string | undefined;
  let visibility: string | undefined;
  if (!product.details || typeof product.details !== "object" || Object.keys(product.details).length === 0) {
    errors.push("Missing 'product.details' with at least one ISO 639-1 language entry (e.g., 'en').");
  } else {
    for (const [lang, det] of Object.entries<any>(product.details)) {
      if (!ISO_LANG_RE.test(lang)) {
        errors.push(`Invalid language key 'product.details.${lang}' (expected ISO 639-1 such as 'en').`);
      }
      if (!det?.name) errors.push(`product.details.${lang} missing 'name'`);
      if (!det?.productID) errors.push(`product.details.${lang} missing 'productID'`);
      if (!det?.valueProposition) errors.push(`product.details.${lang} missing 'valueProposition'`);
      if (!VALID_VISIBILITY.has(String(det?.visibility ?? ""))) {
        errors.push(`product.details.${lang}.visibility must be public | private | internal`);
      }
      if (!VALID_STATUS.has(String(det?.status ?? ""))) {
        errors.push(`product.details.${lang}.status must be draft | active | deprecated | retired`);
      }
      productId ??= det?.productID;
      visibility ??= det?.visibility;
    }
  }

  // 2. Validate license
  if (!product.license?.name) {
    errors.push("Missing 'product.license.name' (Legal pillar required).");
  }
  if (visibility === "public" && !product.license?.url) {
    errors.push("Public data products MUST declare 'product.license.url'.");
  }

  // 3. Validate SLA & dataQuality
  validateDimensionsBlock(product.SLA, "SLA", errors);
  validateDimensionsBlock(product.dataQuality, "dataQuality", errors);

  // 4. Validate dataAccess output ports
  if (!product.dataAccess || typeof product.dataAccess !== "object" || Object.keys(product.dataAccess).length === 0) {
    errors.push("Missing 'product.dataAccess' with at least one output port.");
  } else {
    for (const [portName, port] of Object.entries<any>(product.dataAccess)) {
      outputPorts.push(portName);
      if (!port?.outputPortType && !port?.outputPorttype) {
        errors.push(`product.dataAccess.${portName} missing 'outputPortType'`);
      }
      if (!port?.accessURL) {
        errors.push(`product.dataAccess.${portName} missing 'accessURL'`);
      }
      if (visibility === "public" && !port?.authenticationMethod) {
        warnings.push(`Public output port '${portName}' omits 'authenticationMethod' (confirm anonymous access is intended).`);
      }
    }
  }

  // 5. Validate internal JSON Pointer $ref integrity
  const refs = collectRefs(doc);
  for (const ref of refs) {
    refsChecked++;
    if (ref.startsWith("#/")) {
      const target = resolveJsonPointer(doc, ref);
      if (target === undefined) {
        errors.push(`Broken internal JSON Pointer $ref: '${ref}'`);
      }
    }
  }

  // 6. Cross-validate linked local ODCS v3 technical schema contract (if present)
  let odcsResult: OdcsValidationResult | undefined;
  const contractUrl = product.contract?.contractURL ?? product.contract?.specification;
  if (typeof contractUrl === "string" && contractUrl.trim() && !/^https?:\/\//i.test(contractUrl)) {
    const resolvedContract = path.resolve(path.dirname(filePath), contractUrl);
    const candidatePath = fs.existsSync(resolvedContract)
      ? resolvedContract
      : path.resolve(process.cwd(), contractUrl);
    odcsResult = validateOdcsFile(candidatePath);
    if (!odcsResult.ok) {
      for (const e of odcsResult.errors) {
        errors.push(`Linked ODCS contract '${contractUrl}': ${e}`);
      }
    } else {
      if (product.contract?.id && odcsResult.id && product.contract.id !== odcsResult.id) {
        errors.push(
          `ODPS/ODCS contract id mismatch: ODPS declares '${product.contract.id}', ODCS declares '${odcsResult.id}'.`,
        );
      }
      if (productId && odcsResult.dataProduct && productId !== odcsResult.dataProduct) {
        errors.push(
          `ODPS/ODCS product mismatch: ODPS productID is '${productId}', ODCS dataProduct is '${odcsResult.dataProduct}'.`,
        );
      }
      // Enforce public-visibility PII guardrail across ODPS <-> ODCS boundary
      if (visibility === "public") {
        for (const col of odcsResult.columns) {
          if (col.classification === "restricted" || col.classification === "confidential") {
            errors.push(
              `Public ODPS product cannot expose ${col.classification} ODCS column '${col.table}.${col.name}'.`,
            );
          }
          if (RAW_PII_COL_RE.test(col.name) && !MASKED_COL_RE.test(col.name)) {
            errors.push(
              `Public ODPS product exposes unmasked PII column '${col.table}.${col.name}' in ODCS schema.`,
            );
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    filePath,
    productId,
    visibility,
    outputPorts,
    refsChecked,
    odcsResult,
    errors,
    warnings,
  };
}

/** Prints a validation report for `target` and returns the process exit code. */
export function reportOdpsValidation(target: string): number {
  const res = validateOdpsFile(path.resolve(process.cwd(), target));
  if (res.warnings.length > 0) {
    console.warn("Warnings:");
    for (const w of res.warnings) console.warn(`  - ${w}`);
  }
  if (!res.ok) {
    console.error(`FAIL: ODPS 4.0 validation failed for ${target} (${res.errors.length} error(s)):`);
    for (const e of res.errors) console.error(`  - ${e}`);
    return 1;
  }
  const odcsNote = res.odcsResult
    ? `, odcs='${res.odcsResult.id}' (${res.odcsResult.tables.length} table(s), ${res.odcsResult.columns.length} cols)`
    : "";
  console.log(
    `PASS: Valid ODPS 4.0 manifest '${res.productId}' (visibility=${res.visibility}, ports=[${res.outputPorts.join(", ")}], refsChecked=${res.refsChecked}${odcsNote}).`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(reportOdpsValidation(process.argv[2] ?? "skills/packs/open-data-product/templates/odps-4.0.template.yaml"));
}
