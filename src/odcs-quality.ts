/**
 * Reads and judges the data quality rules of an ODCS v3 contract.
 *
 * The standard puts rules on a schema object (`schema[].quality`) or on a property
 * (`schema[].properties[].quality`). A `quality` list at the top level is not part of the standard;
 * it is still read, with a warning, because older contracts written with this framework have it.
 *
 * Where the standard leaves room, this follows the Data Contract CLI: a query without a value fails,
 * several bounds must all hold, and `mustBeBetween` includes both ends.
 */

export type RawRule = Record<string, unknown>;

/** The table and column a rule belongs to. `column` is the physical name. */
export interface RuleScope {
  table?: string;
  column?: string;
  /** Column names as they are in the database, by the name the contract uses. */
  columns: Map<string, string>;
}

interface Bound {
  expected: string;
  holds: (observed: number) => boolean;
  /** The numbers at which the answer can change. */
  limits: number[];
}

export interface OdcsQualityRule {
  /** The id or name in the contract. */
  id?: string;
  type: "library" | "sql" | "text" | "custom";
  metric?: string;
  query?: string;
  /** The tool a `custom` rule is written for, such as soda. */
  engine?: string;
  arguments: Record<string, unknown>;
  percent: boolean;
  /** Whether a failure blocks. */
  severity: "error" | "warning" | "info";
  bounds: Bound[];
  /** Short text that lets a person find the rule in the contract. */
  label: string;
  scope: RuleScope;
}

export interface ReadQualityRules {
  rules: OdcsQualityRule[];
  /** True when rules sit at the top level, where the standard does not allow them. */
  hasTopLevelRules: boolean;
}

const NON_BLOCKING = new Set(["info", "warning", "warn", "low", "minor", "trivial"]);

type Compare = (observed: number, limit: number) => boolean;
const SINGLE_LIMIT: Record<string, [symbol: string, compare: Compare]> = {
  mustBe: ["==", (o, l) => o === l],
  mustNotBe: ["!=", (o, l) => o !== l],
  mustBeGreaterThan: [">", (o, l) => o > l],
  mustBeGreaterOrEqualTo: [">=", (o, l) => o >= l],
  mustBeLessThan: ["<", (o, l) => o < l],
  mustBeLessOrEqualTo: ["<=", (o, l) => o <= l],
};
/** Names earlier versions of this framework used. They are not in the standard. */
const OLD_OPERATOR_NAMES: Record<string, string> = {
  mustBeNot: "mustNotBe",
  mustBeGreaterThanOrEqualTo: "mustBeGreaterOrEqualTo",
  mustBeLessThanOrEqualTo: "mustBeLessOrEqualTo",
};

function readBounds(raw: RawRule): Bound[] {
  const bounds: Bound[] = [];
  for (const [key, value] of Object.entries(raw)) {
    const name = OLD_OPERATOR_NAMES[key] ?? key;
    const single = SINGLE_LIMIT[name];
    if (single && (typeof value === "number" || typeof value === "boolean")) {
      const [symbol, compare] = single;
      bounds.push({ expected: `${symbol} ${value}`, holds: (o) => compare(o, Number(value)), limits: [Number(value)] });
    }
    if ((name === "mustBeBetween" || name === "mustNotBeBetween") && Array.isArray(value)) {
      const [low, high] = value;
      if (typeof low !== "number" || typeof high !== "number") continue;
      const inside = name === "mustBeBetween";
      bounds.push({
        expected: `${inside ? "" : "not "}between [${low}, ${high}]`,
        holds: (o) => (o >= low && o <= high) === inside,
        limits: [low, high],
      });
    }
  }
  return bounds;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function readRule(raw: RawRule, scope: RuleScope): OdcsQualityRule {
  // `library` is the default type, and `rule` is the old name of `metric`.
  const metric = text(raw.metric) ?? text(raw.rule);
  const type = (text(raw.type) ?? "library") as OdcsQualityRule["type"];
  const query = text(raw.query);
  const severity = (text(raw.severity) ?? "error").toLowerCase();
  const place = [scope.table, scope.column].filter(Boolean).join(".");
  return {
    id: text(raw.id) ?? text(raw.name),
    type,
    metric,
    query,
    engine: text(raw.engine),
    arguments: raw.arguments && typeof raw.arguments === "object" ? (raw.arguments as Record<string, unknown>) : {},
    percent: /^(percent|%)$/i.test(text(raw.unit) ?? ""),
    severity: NON_BLOCKING.has(severity) ? (severity === "info" ? "info" : "warning") : "error",
    bounds: readBounds(raw),
    label:
      text(raw.name) ??
      text(raw.description) ??
      (metric ? `${metric}(${place || String(raw.id ?? "contract")})` : (query?.slice(0, 80) ?? String(raw.id ?? type))),
    scope,
  };
}

const list = (v: unknown): RawRule[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

export function readQualityRules(doc: Record<string, unknown>): ReadQualityRules {
  const rules: OdcsQualityRule[] = [];
  const tables = list(doc.schema).map((object) => {
    const properties = list(object.properties);
    const columns = new Map(properties.map((p) => [String(p.name), String(p.physicalName ?? p.name)]));
    return { object, properties, columns, table: String(object.physicalName ?? object.name ?? "") };
  });

  for (const { object, properties, columns, table } of tables) {
    for (const raw of list(object.quality)) rules.push(readRule(raw, { table, columns }));
    for (const property of properties) {
      const column = columns.get(String(property.name));
      for (const raw of list(property.quality)) rules.push(readRule(raw, { table, column, columns }));
    }
  }

  const topLevel = list(doc.quality);
  for (const raw of topLevel) {
    const wanted = text((raw.arguments as Record<string, unknown> | undefined)?.property);
    const owner = tables.find((t) => (wanted ? t.columns.has(wanted) : true));
    rules.push(
      readRule(raw, {
        table: owner?.table,
        column: wanted ? owner?.columns.get(wanted) : undefined,
        columns: owner?.columns ?? new Map(),
      }),
    );
  }
  return { rules, hasTopLevelRules: topLevel.length > 0 };
}

/** Whether a value satisfies every bound. A missing value never does. */
export function judge(observed: number | null, rule: OdcsQualityRule): { ok: boolean; expected: string } {
  return {
    ok: observed !== null && rule.bounds.every((b) => b.holds(observed)),
    expected: rule.bounds.map((b) => b.expected).join(" and "),
  };
}

/**
 * Fills `{object}`, `{property}` and their common synonyms, with or without `$`, and `${VAR:-default}`.
 * A variable without a default is an error: a contract from a repository must not read the environment.
 */
export function fillPlaceholders(query: string, scope: RuleScope, quote: (ident: string) => string): string {
  return query
    .replace(/(["`]?)\$?\{(object|table|model|property|column|field)\}\1/g, (_all, _q, name: string) => {
      const ident = /^(object|table|model)$/.test(name) ? scope.table : scope.column;
      if (!ident) throw new Error(`{${name}} is used, but the rule is not on a ${name === "object" ? "table" : name}`);
      return quote(ident);
    })
    .replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_all, name: string, fallback?: string) => {
      if (fallback === undefined) throw new Error(`variable \${${name}} has no default`);
      return fallback;
    });
}
