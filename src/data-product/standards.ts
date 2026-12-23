/**
 * Recognises which data product standard a document follows and gives its official schema.
 *
 * Two standards are called ODPS:
 *   - Bitol's Open Data Product Standard (`kind: DataProduct`), made to go with ODCS
 *   - the Open Data Product Initiative's Open Data Product Specification (`product.details`)
 */
import odcs302 from "../../schemas/official/odcs-v3.0.2.json";
import odcs310 from "../../schemas/official/odcs-v3.1.0.json";
import odcs320 from "../../schemas/official/odcs-v3.2.0.json";
import bitol100 from "../../schemas/official/odps-bitol-v1.0.0.json";
import bitol110 from "../../schemas/official/odps-bitol-v1.1.0.json";
import odpi41 from "../../schemas/official/odps-odpi-v4.1.json";
import { SchemaValidator } from "./json-schema.ts";

export type StandardId = "odcs" | "odps-bitol" | "odps-odpi";

const STANDARDS: Record<StandardId, { name: string; newest: string; schemas: Record<string, object> }> = {
  odcs: {
    name: "ODCS",
    newest: "v3.2.0",
    schemas: { "v3.0.0": odcs302, "v3.0.1": odcs302, "v3.0.2": odcs302, "v3.1.0": odcs310, "v3.2.0": odcs320 },
  },
  "odps-bitol": {
    name: "Bitol ODPS",
    newest: "v1.1.0",
    schemas: { "v1.0.0": bitol100, "v1.1.0": bitol110 },
  },
  "odps-odpi": {
    name: "ODPI ODPS",
    newest: "4.1",
    // The published 4.0 schema rejects the examples in the 4.0 documentation; the 4.1 schema fits them.
    schemas: { "4.0": odpi41, "4.1": odpi41 },
  },
};

export interface Recognised {
  standard: StandardId;
  /** For people, such as `ODCS v3.1.0`. */
  label: string;
  /** Absent when the version is not supported; then `problem` says what to do. */
  validator?: SchemaValidator;
  problem?: string;
}

const validators = new Map<object, SchemaValidator>();
function validatorFor(schema: object): SchemaValidator {
  let validator = validators.get(schema);
  if (!validator) validators.set(schema, (validator = new SchemaValidator(schema as never)));
  return validator;
}

/** The parts of a version as numbers, so 3.10 counts as newer than 3.2. */
const isNewer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => (v.match(/\d+/g) ?? []).map(Number));
  for (let i = 0; i < 3; i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) > (y![i] ?? 0);
  return false;
};

function withVersion(standard: StandardId, version: string): Recognised {
  const { name, newest, schemas } = STANDARDS[standard];
  const label = `${name} ${version || "(no version)"}`;
  const schema = schemas[version];
  if (schema) return { standard, label, validator: validatorFor(schema) };
  const supported = Object.keys(schemas).join(", ");
  const advice = !version
    ? `Add the version. The newest is ${newest}.`
    : isNewer(version, newest)
      ? `This check knows versions up to ${newest}. Update it to check this file.`
      : `Move the file to ${newest}.`;
  return { standard, label, problem: `${label} is not supported (supported: ${supported}). ${advice}` };
}

/** Undefined when the document follows none of the standards. */
export function recognise(doc: unknown): Recognised | undefined {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return undefined;
  const d = doc as Record<string, unknown>;
  const apiVersion = typeof d.apiVersion === "string" ? d.apiVersion : "";
  if (d.kind === "DataContract") return withVersion("odcs", apiVersion);
  if (d.kind === "DataProduct") return withVersion("odps-bitol", apiVersion);
  if ("dataContractSpecification" in d) {
    return {
      standard: "odcs",
      label: "Data Contract Specification",
      problem: "This file follows the older Data Contract Specification, which ODCS replaced. Move it to ODCS v3.2.0.",
    };
  }
  const product = d.product as Record<string, unknown> | undefined;
  if (typeof product === "object" && product !== null && "details" in product) {
    // `4.0` without quotes is the number 4.
    const raw = String(d.version ?? "").replace(/^v/, "");
    return withVersion("odps-odpi", /^\d+$/.test(raw) ? `${raw}.0` : raw);
  }
  return undefined;
}
