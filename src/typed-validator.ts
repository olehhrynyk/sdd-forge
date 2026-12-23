import fs from "node:fs";
import path from "node:path";
import { FRAMEWORK_ROOT } from "./framework.ts";

export interface SchemaValidationIssue {
  path: string;
  keyword: string;
  message: string;
}

export interface SchemaValidationResult {
  ok: boolean;
  schemaPath?: string;
  targetPath?: string;
  issues: SchemaValidationIssue[];
}

export interface ProjectSchemaValidationReport {
  ok: boolean;
  filesChecked: number;
  results: SchemaValidationResult[];
}

export type JsonSchemaNode = Record<string, unknown>;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isValidCalendarDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidIsoTimestamp(raw: string): boolean {
  if (!ISO_DATETIME_RE.test(raw)) return false;
  const datePart = raw.slice(0, 10);
  if (!isValidCalendarDate(datePart)) return false;
  return !Number.isNaN(Date.parse(raw));
}

function resolveLocalRef(rootSchema: JsonSchemaNode, ref: string): JsonSchemaNode | null {
  if (!ref.startsWith("#/")) return null;
  const parts = ref.slice(2).split("/");
  let cur: unknown = rootSchema;
  for (const part of parts) {
    if (!cur || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return cur && typeof cur === "object" ? (cur as JsonSchemaNode) : null;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

function valueTypeLabel(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function validateNode(
  value: unknown,
  schema: JsonSchemaNode,
  rootSchema: JsonSchemaNode,
  jsonPath: string,
  issues: SchemaValidationIssue[],
): void {
  if (typeof schema.$ref === "string") {
    const resolved = resolveLocalRef(rootSchema, schema.$ref);
    if (resolved) {
      validateNode(value, resolved, rootSchema, jsonPath, issues);
      return;
    }
  }

  // `const`
  if ("const" in schema) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const)) {
      issues.push({
        path: jsonPath,
        keyword: "const",
        message: `expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`,
      });
      return;
    }
  }

  // `type` (single string or union array)
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? (schema.type as string[]) : [String(schema.type)];
    const ok = allowed.some((t) => matchesType(value, t));
    if (!ok) {
      issues.push({
        path: jsonPath,
        keyword: "type",
        message: `expected ${allowed.join(" | ")}, got ${valueTypeLabel(value)} (${JSON.stringify(value)?.slice(0, 60)})`,
      });
      return;
    }
  }

  // `enum`
  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum as unknown[];
    if (!allowed.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
      issues.push({
        path: jsonPath,
        keyword: "enum",
        message: `expected one of [${allowed.map((v) => JSON.stringify(v)).join(", ")}], got ${JSON.stringify(value)}`,
      });
    }
  }

  // Combinators: allOf / anyOf / oneOf
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf as JsonSchemaNode[]) {
      validateNode(value, sub, rootSchema, jsonPath, issues);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const subs = schema.anyOf as JsonSchemaNode[];
    const anyPassed = subs.some((sub) => {
      const subIssues: SchemaValidationIssue[] = [];
      validateNode(value, sub, rootSchema, jsonPath, subIssues);
      return subIssues.length === 0;
    });
    if (!anyPassed) {
      issues.push({
        path: jsonPath,
        keyword: "anyOf",
        message: `value did not satisfy any allowed schema branch`,
      });
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const subs = schema.oneOf as JsonSchemaNode[];
    let passCount = 0;
    for (const sub of subs) {
      const subIssues: SchemaValidationIssue[] = [];
      validateNode(value, sub, rootSchema, jsonPath, subIssues);
      if (subIssues.length === 0) passCount++;
    }
    if (passCount !== 1) {
      issues.push({
        path: jsonPath,
        keyword: "oneOf",
        message: `value matched ${passCount} schema branch(es), expected exactly 1`,
      });
    }
  }

  // String constraints
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push({
        path: jsonPath,
        keyword: "minLength",
        message: `string length ${value.length} < minimum ${schema.minLength}`,
      });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push({
        path: jsonPath,
        keyword: "maxLength",
        message: `string length ${value.length} > maximum ${schema.maxLength}`,
      });
    }
    if (typeof schema.pattern === "string") {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        issues.push({
          path: jsonPath,
          keyword: "pattern",
          message: `string '${value}' does not match pattern /${schema.pattern}/`,
        });
      }
    }
    if (schema.format === "date" && !isValidCalendarDate(value)) {
      issues.push({
        path: jsonPath,
        keyword: "format",
        message: `invalid ISO calendar date '${value}' (expected YYYY-MM-DD)`,
      });
    }
    if (schema.format === "date-time" && !isValidIsoTimestamp(value) && !isValidCalendarDate(value)) {
      issues.push({
        path: jsonPath,
        keyword: "format",
        message: `invalid ISO date-time '${value}'`,
      });
    }
  }

  // Numeric constraints
  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push({
        path: jsonPath,
        keyword: "minimum",
        message: `value ${value} < minimum ${schema.minimum}`,
      });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push({
        path: jsonPath,
        keyword: "maximum",
        message: `value ${value} > maximum ${schema.maximum}`,
      });
    }
  }

  // Array constraints
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push({
        path: jsonPath,
        keyword: "minItems",
        message: `array length ${value.length} < minItems ${schema.minItems}`,
      });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issues.push({
        path: jsonPath,
        keyword: "maxItems",
        message: `array length ${value.length} > maxItems ${schema.maxItems}`,
      });
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], schema.items as JsonSchemaNode, rootSchema, `${jsonPath}[${i}]`, issues);
      }
    }
  }

  // Object constraints
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required as string[]) {
        if (!(reqKey in obj) || obj[reqKey] === undefined) {
          issues.push({
            path: `${jsonPath}.${reqKey}`,
            keyword: "required",
            message: `missing required property '${reqKey}'`,
          });
        }
      }
    }
    const props = (schema.properties ?? {}) as Record<string, JsonSchemaNode>;
    for (const [k, v] of Object.entries(obj)) {
      const childPath = `${jsonPath}.${k}`;
      if (k in props) {
        validateNode(v, props[k], rootSchema, childPath, issues);
      } else if (schema.additionalProperties === false) {
        issues.push({
          path: childPath,
          keyword: "additionalProperties",
          message: `unexpected property '${k}' not allowed by schema`,
        });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateNode(v, schema.additionalProperties as JsonSchemaNode, rootSchema, childPath, issues);
      }
    }
  }
}

/**
 * Strongly-typed recursive JSON Schema validator (zero external dependencies).
 */
export function validateAgainstJsonSchema(
  data: unknown,
  schema: JsonSchemaNode,
  meta?: { schemaPath?: string; targetPath?: string },
): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  validateNode(data, schema, schema, "$", issues);
  return {
    ok: issues.length === 0,
    schemaPath: meta?.schemaPath,
    targetPath: meta?.targetPath,
    issues,
  };
}

function findSchemasDir(startDir: string): string | null {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth <= 6; depth++) {
    const cand = path.join(cur, "schemas");
    if (fs.existsSync(path.join(cand, "config.schema.json"))) return cand;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const bundled = path.join(FRAMEWORK_ROOT, "schemas");
  return fs.existsSync(path.join(bundled, "config.schema.json")) ? bundled : null;
}

/**
 * Validates canonical `.sdd/*.yaml` files in a Data Product against `schemas/*.schema.json`.
 */
export function validateProjectSchemas(
  projectRoot: string,
  opts?: { schemasDir?: string; initiativeId?: string },
): ProjectSchemaValidationReport {
  const resolvedRoot = path.resolve(projectRoot);
  const schemasDir = opts?.schemasDir ? path.resolve(opts.schemasDir) : findSchemasDir(resolvedRoot);
  if (!schemasDir) {
    return {
      ok: false,
      filesChecked: 0,
      results: [
        {
          ok: false,
          issues: [{ path: "$", keyword: "schema", message: `Could not locate schemas/ directory from ${resolvedRoot}` }],
        },
      ],
    };
  }

  const contextRel = opts?.initiativeId ? `.sdd/initiatives/${opts.initiativeId}/context.yaml` : ".sdd/context.yaml";
  const pairs: Array<{ targetRel: string; schemaFile: string; required: boolean }> = [
    { targetRel: ".sdd/config.yaml", schemaFile: "config.schema.json", required: true },
    { targetRel: contextRel, schemaFile: "context.schema.json", required: true },
    { targetRel: ".sdd/skills.yaml", schemaFile: "skills.schema.json", required: false },
    { targetRel: ".sdd/tools.yaml", schemaFile: "tools.schema.json", required: false },
  ];

  const results: SchemaValidationResult[] = [];
  for (const pair of pairs) {
    const targetFull = path.join(resolvedRoot, pair.targetRel);
    const schemaFull = path.join(schemasDir, pair.schemaFile);
    if (!fs.existsSync(targetFull)) {
      if (pair.required) {
        results.push({
          ok: false,
          schemaPath: pair.schemaFile,
          targetPath: pair.targetRel,
          issues: [{ path: "$", keyword: "file", message: `Required file missing: ${pair.targetRel}` }],
        });
      }
      continue;
    }
    if (!fs.existsSync(schemaFull)) continue;

    let parsedData: unknown;
    try {
      parsedData = Bun.YAML.parse(fs.readFileSync(targetFull, "utf8"));
    } catch (err) {
      results.push({
        ok: false,
        schemaPath: pair.schemaFile,
        targetPath: pair.targetRel,
        issues: [{ path: "$", keyword: "yaml", message: `Invalid YAML: ${err instanceof Error ? err.message : String(err)}` }],
      });
      continue;
    }

    const schema = JSON.parse(fs.readFileSync(schemaFull, "utf8")) as JsonSchemaNode;
    results.push(
      validateAgainstJsonSchema(parsedData, schema, {
        schemaPath: pair.schemaFile,
        targetPath: pair.targetRel,
      }),
    );
  }

  return {
    ok: results.every((r) => r.ok),
    filesChecked: results.length,
    results,
  };
}
