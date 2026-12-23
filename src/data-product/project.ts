/** The data product of an SDD project: `odps.yaml` in its root and the contracts it links to. */
import fs from "node:fs";
import path from "node:path";
import { checkDataProducts, contractsOf, isProduct, type CheckResult } from "./check.ts";
import { readDataProduct, type DataProduct } from "./product.ts";
import { parseYaml } from "./yaml.ts";

export const PRODUCT_FILE = "odps.yaml";

export interface ProjectProduct {
  product: DataProduct;
  /** Contracts in the order of the output ports. Links that lead nowhere are left out. */
  contracts: Array<{ file: string; doc: Record<string, unknown> }>;
  check: CheckResult;
}

/** The product alone, without its contracts and checks. Undefined when it cannot be read as one. */
export function readProduct(productFile: string): DataProduct | undefined {
  try {
    return readDataProduct(parseYaml(fs.readFileSync(productFile, "utf8")).value);
  } catch {
    return undefined;
  }
}

/** Undefined when the file is missing or is not a data product. It may still have errors, see `check`. */
export function readProjectProduct(productFile: string): ProjectProduct | undefined {
  if (!fs.existsSync(productFile)) return undefined;
  const product = readProduct(productFile);
  if (!product) return undefined;
  const folder = path.dirname(path.resolve(productFile));
  // A repository can have a copy of our packs, with templates in them.
  const exclude = [path.join(folder, "skills/packs")];
  const check = checkDataProducts({ paths: [path.resolve(productFile)], contracts: [folder], exclude, cwd: folder });

  const source = check.documents.filter(isProduct).find((d) => !d.foreign);
  const contracts = source ? new Set([...product.outputPorts, ...(product.contract ? [product.contract] : [])].flatMap((port) => contractsOf(source, port, check.documents))) : [];
  return { product, contracts: [...contracts].map(({ file, doc }) => ({ file, doc })), check };
}
