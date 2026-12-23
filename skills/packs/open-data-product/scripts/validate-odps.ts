#!/usr/bin/env bun
/**
 * Validates a data product and the contracts it links to: the official schemas, the links between the
 * files, the SDD rules (../policy.yaml) and the company's data-product-policy.yaml.
 *
 * Products use Bitol's Open Data Product Standard. A product in the other ODPS, the Open Data Product
 * Specification of the Open Data Product Initiative, is validated too.
 */
import fs from "node:fs";
import path from "node:path";
import { readProjectProduct } from "../../../../src/data-product/project.ts";
import { checkWithRules, summariseContract, type OdcsContractSummary } from "./validate-odcs.ts";

export interface OdpsValidationResult {
  ok: boolean;
  filePath: string;
  /** Such as `Bitol ODPS v1.1.0`. */
  standard?: string;
  productId?: string;
  visibility?: string;
  outputPorts: string[];
  /** The linked contracts, in the order of the output ports. */
  contracts: OdcsContractSummary[];
  /** Of the product and its contracts. */
  errors: string[];
  warnings: string[];
}

export function validateOdpsFile(filePath: string): OdpsValidationResult {
  const nothing: OdpsValidationResult = { ok: false, filePath, outputPorts: [], contracts: [], errors: [], warnings: [] };
  if (!fs.existsSync(filePath)) return { ...nothing, errors: [`File not found: ${filePath}`] };
  const file = path.resolve(filePath);
  const folder = path.dirname(file);
  const project = readProjectProduct(file);
  // The linked contracts are checked too. Other files that were found only serve to resolve links.
  const { check, errors, warnings } = checkWithRules({
    paths: [file, ...(project?.contracts ?? []).map((c) => c.file)],
    contracts: project?.check.documents.map((d) => d.file),
    cwd: folder,
  });
  if (!project) {
    return { ...nothing, warnings, errors: errors.length > 0 ? errors : [`${path.basename(filePath)} is not a data product. It needs 'kind: DataProduct'.`] };
  }
  const { product, contracts } = project;
  return {
    ok: errors.length === 0,
    filePath,
    standard: check.files[0]?.label,
    productId: product.id,
    visibility: product.visibility,
    outputPorts: product.outputPorts.map((p) => p.name),
    contracts: contracts.map((c) => summariseContract(c.file, c.doc)),
    errors,
    warnings,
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
