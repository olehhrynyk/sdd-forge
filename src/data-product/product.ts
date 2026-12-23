/** One view of a data product, whichever of the two ODPS standards describes it. */
import { asObject as obj, asText as text, ownerOf } from "./contract.ts";
import type { Path } from "./json-schema.ts";

export interface OutputPort {
  name: string;
  version?: string;
  type?: string;
  format?: string;
  contractId?: string;
  path: Path;
}

export interface ContractLink {
  contractId?: string;
  version?: string;
  /** A file or URL, for ODPI documents. */
  location?: string;
  path: Path;
}

export interface DataProduct {
  standard: "odps-bitol" | "odps-odpi";
  /** The version of the standard, such as `v1.1.0`. */
  specVersion: string;
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  status?: string;
  visibility?: string;
  owner?: string;
  license?: string;
  licenseUrl?: string;
  outputPorts: OutputPort[];
  /** Contracts this product depends on. */
  inputs: ContractLink[];
  /** ODPI has one contract for the whole product. In Bitol's standard each port has its own. */
  contract?: ContractLink;
}

type Obj = Record<string, unknown>;
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);

/** A value from `customProperties`, the place both Bitol standards give to what they have no field for. */
export function customProperty(holder: unknown, name: string): string | undefined {
  return text(list(obj(holder).customProperties).find((p) => p.property === name)?.value);
}

function readBitol(doc: Obj): DataProduct {
  const outputs = list(doc.outputPorts);
  const description = obj(doc.description);
  return {
    standard: "odps-bitol",
    specVersion: text(doc.apiVersion) ?? "",
    id: text(doc.id),
    name: text(doc.name),
    version: text(doc.version),
    description: [description.purpose, description.usage].map(text).filter(Boolean).join(" ") || undefined,
    status: text(doc.status),
    visibility: customProperty(doc, "visibility"),
    owner: ownerOf(doc),
    license: customProperty(doc, "license"),
    licenseUrl: customProperty(doc, "licenseUrl"),
    outputPorts: outputs.map((port, i) => ({
      name: text(port.name) ?? `#${i + 1}`,
      version: text(port.version),
      type: text(port.type),
      format: customProperty(port, "format"),
      contractId: text(port.contractId),
      path: ["outputPorts", i],
    })),
    inputs: [
      ...list(doc.inputPorts).map((port, i) => ({ contractId: text(port.contractId), path: ["inputPorts", i, "contractId"] })),
      ...outputs.flatMap((port, i) =>
        list(port.inputContracts).map((input, j) => ({
          contractId: text(input.id),
          version: text(input.version),
          path: ["outputPorts", i, "inputContracts", j],
        })),
      ),
    ],
  };
}

function readOdpi(doc: Obj): DataProduct {
  const product = obj(doc.product);
  const languages = obj(product.details);
  const language = "en" in languages ? "en" : Object.keys(languages)[0];
  const details = obj(language && languages[language]);
  const holder = obj(product.dataHolder);
  const contract = obj(product.contract);
  const license = obj(product.license);
  const location = text(contract.contractURL) ?? text(contract.$ref);
  return {
    standard: "odps-odpi",
    specVersion: text(doc.version) ?? "",
    id: text(details.productID),
    name: text(details.name),
    version: text(details.productVersion),
    description: text(details.description),
    status: text(details.status),
    visibility: text(details.visibility),
    owner: text(holder.owner) ?? text(holder.organization) ?? text(obj(Object.values(holder)[0]).legalName),
    license: text(license.name) ?? text(obj(license.scope).definition),
    licenseUrl: text(license.url),
    outputPorts: Object.entries(obj(product.dataAccess)).map(([name, port]) => ({
      name,
      type: text(obj(port).outputPortType),
      format: text(obj(port).format),
      contractId: text(contract.id),
      path: ["product", "dataAccess", name],
    })),
    inputs: [],
    ...(product.contract
      ? { contract: { contractId: text(contract.id), location, path: ["product", "contract", ...(contract.contractURL ? ["contractURL"] : [])] } }
      : {}),
  };
}

/** Undefined when the document is not a data product. It does not have to be valid. */
export function readDataProduct(doc: unknown): DataProduct | undefined {
  const d = obj(doc);
  if (d.kind === "DataProduct") return readBitol(d);
  if ("details" in obj(d.product)) return readOdpi(d);
  return undefined;
}

/** Whether people may already rely on the product. */
export const isLive = (product: DataProduct): boolean => product.status === "active" || product.status === "production";
