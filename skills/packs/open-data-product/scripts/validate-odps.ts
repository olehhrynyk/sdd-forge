#!/usr/bin/env bun
/**
 * Validates a data product and the contracts it links to, in two layers:
 *   1. the official schemas and the links between the files (src/data-product/)
 *   2. SDD rules: what the standards leave open, but our gates rely on
 *
 * Products use Bitol's Open Data Product Standard. A product in the other ODPS, the Open Data Product
 * Specification of the Open Data Product Initiative, is validated too.
 */
import fs from "node:fs";
import path from "node:path";
import { checkDataProducts } from "../../../../src/data-product/check.ts";
import { customProperty, type DataProduct } from "../../../../src/data-product/product.ts";
import { readProjectProduct } from "../../../../src/data-product/project.ts";
import { parseYaml } from "../../../../src/data-product/yaml.ts";
import { describeFinding, findMarkers, validateOdcsFile, type OdcsValidationResult } from "./validate-odcs.ts";

export interface OdpsValidationResult {
  ok: boolean;
  filePath: string;
  /** Such as `Bitol ODPS v1.1.0`. */
  standard?: string;
  productId?: string;
  visibility?: string;
  outputPorts: string[];
  /** The linked contracts, in the order of the output ports. */
  contracts: OdcsValidationResult[];
  /** The first linked contract. */
  odcsResult?: OdcsValidationResult;
  errors: string[];
  warnings: string[];
}

const STATUSES = ["proposed", "draft", "active", "deprecated", "retired"];
const VISIBILITIES = ["public", "private", "internal"];
const RAW_PII_COL_RE = /(?:^|_)(?:email|phone|ssn|passport|national_id)(?:$|_)/i;
const MASKED_COL_RE = /(?:_hash|_hashed|_masked|_token|_redacted)$/i;

function bitolRules(doc: unknown, product: DataProduct): string[] {
  const errors: string[] = [];
  const need = (ok: unknown, message: string) => ok || errors.push(`SDD rule: ${message}`);
  need(product.description && product.description.length >= 10, "'description.purpose' must say what the product is for.");
  need(STATUSES.includes(product.status ?? ""), `'status' must be one of ${STATUSES.join(", ")}.`);
  need(VISIBILITIES.includes(product.visibility ?? ""), `customProperties needs 'visibility' with one of ${VISIBILITIES.join(", ")}. The approval gates depend on it.`);
  need(product.owner, "'team.members' must name a person with the role owner.");
  need(product.outputPorts.length > 0, "the product needs at least one output port.");
  for (const port of product.outputPorts) need(port.contractId, `output port '${port.name}' needs a 'contractId'.`);
  need(customProperty(doc, "license"), "customProperties needs a 'license'.");
  return errors;
}

/** A public product needs its license terms, and may not show personal data. */
function publicRules(product: DataProduct, licenseUrl: string | undefined, contracts: OdcsValidationResult[]): string[] {
  if (product.visibility !== "public") return [];
  const errors: string[] = [];
  if (!/^https?:\/\/(?!.*example\.(?:com|org))/.test(licenseUrl ?? "")) errors.push("SDD rule: a public product needs a real license URL ('licenseUrl' in customProperties).");
  for (const column of contracts.flatMap((c) => c.columns)) {
    const name = `${column.table}.${column.name}`;
    if (column.classification === "restricted" || column.classification === "confidential") {
      errors.push(`SDD rule: a public product cannot expose the ${column.classification} column '${name}'.`);
    }
    if (RAW_PII_COL_RE.test(column.name) && !MASKED_COL_RE.test(column.name)) {
      errors.push(`SDD rule: a public product cannot expose unmasked personal data in '${name}'.`);
    }
  }
  return errors;
}

export function validateOdpsFile(filePath: string): OdpsValidationResult {
  const result: OdpsValidationResult = { ok: false, filePath, outputPorts: [], contracts: [], errors: [], warnings: [] };
  if (!fs.existsSync(filePath)) {
    result.errors.push(`File not found: ${filePath}`);
    return result;
  }
  const folder = path.dirname(path.resolve(filePath));
  const project = readProjectProduct(filePath);
  const check = project?.check ?? checkDataProducts({ paths: [path.resolve(filePath)], cwd: folder });
  for (const f of check.findings) (f.level === "error" ? result.errors : result.warnings).push(describeFinding(f));
  if (!project) {
    if (result.errors.length === 0) result.errors.push(`${path.basename(filePath)} is not a data product. It needs 'kind: DataProduct'.`);
    return result;
  }

  const { product } = project;
  const raw = fs.readFileSync(filePath, "utf8");
  const doc = parseYaml(raw).value as { product?: { license?: { url?: unknown } } };
  const contracts = project.contracts.map((c) => validateOdcsFile(c.file, folder));
  for (const contract of contracts) result.errors.push(...contract.errors.map((e) => `Linked contract: ${e}`));

  const isBitol = product.standard === "odps-bitol";
  const licenseUrl = isBitol ? customProperty(doc, "licenseUrl") : String(doc.product?.license?.url ?? "");
  result.errors.push(...findMarkers(raw), ...(isBitol ? bitolRules(doc, product) : []), ...publicRules(product, licenseUrl, contracts));
  return {
    ...result,
    ok: result.errors.length === 0,
    standard: check.files[0]?.label,
    productId: product.id,
    visibility: product.visibility,
    outputPorts: product.outputPorts.map((p) => p.name),
    contracts,
    odcsResult: contracts[0],
  };
}

/** Prints a validation report for `target` and returns the process exit code. */
export function reportOdpsValidation(target: string): number {
  const res = validateOdpsFile(path.resolve(process.cwd(), target));
  for (const w of res.warnings) console.warn(`WARN: ${w}`);
  if (!res.ok) {
    console.error(`FAIL: ${target} is not a valid data product (${res.errors.length} error(s)):`);
    for (const e of res.errors) console.error(`  - ${e}`);
    return 1;
  }
  const contracts = res.contracts.map((c) => `'${c.id}' (${c.tables.length} table(s), ${c.columns.length} columns)`).join(", ");
  console.log(`PASS: Valid ${res.standard} product '${res.productId}' (visibility=${res.visibility}, ports=[${res.outputPorts.join(", ")}], contracts=[${contracts}]).`);
  return 0;
}

if (import.meta.main) {
  process.exit(reportOdpsValidation(process.argv[2] ?? "skills/packs/open-data-product/templates/product.odps.yaml"));
}
