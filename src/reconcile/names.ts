/** Names of tables and columns in a mapping, read as SQL reads them. */

export type Engine = "sqlite" | "oracle" | "snowflake" | "postgres" | "mysql" | "duckdb";
/** Databases that people query with their own client. */
export type ServerEngine = Exclude<Engine, "sqlite">;
export const SERVER_ENGINES = ["oracle", "snowflake", "postgres", "mysql", "duckdb"] as const satisfies readonly ServerEngine[];

const PART = /^(?:"((?:[^"\p{Cc}]|"")+)"|([\p{L}_][\p{L}\p{N}_$#]*))/u;
/** MySQL writes names in backticks. Double quotes mean the same here as everywhere else. */
const BACKTICKS = /^`((?:[^`\p{Cc}]|``)+)`/u;

/** ASCII-only lowercasing, matching PostgreSQL and DuckDB identifier folding without collapsing Unicode characters like Ä/ä. */
export const asciiLower = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** What the database makes of a name without quotes. PostgreSQL changes only the letters A to Z. */
function fold(name: string, engine: Engine): string {
  if (engine === "oracle" || engine === "snowflake") return name.toUpperCase();
  return engine === "postgres" ? asciiLower(name) : name;
}

/**
 * The name a column has in the other database when nobody gave it another one. `ORDER_ID` in Oracle and `order_id` in PostgreSQL
 * are what both make of the same name without quotes.
 */
export const carryName = (name: string, from: Engine, to: Engine): string => (from !== to && PLAIN[from].test(name) ? fold(name, to) : name);

/** `sales.orders` as `["SALES", "ORDERS"]` in Oracle and Snowflake, and as `["sales", "orders"]` in PostgreSQL. */
export function parseName(text: string, engine: Engine): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (true) {
    const ticks = engine === "mysql" ? BACKTICKS.exec(rest) : null;
    const match = ticks ?? PART.exec(rest);
    if (!match) throw new Error(`'${text}' is not a name. Put a name with spaces or other signs in double quotes.`);
    parts.push(ticks ? ticks[1]!.replaceAll("``", "`") : (match[1]?.replaceAll('""', '"') ?? fold(match[2]!, engine)));
    rest = rest.slice(match[0].length);
    if (rest === "") return parts;
    if (rest[0] !== ".") throw new Error(`'${text}' is not a name. Put a name with spaces or other signs in double quotes.`);
    rest = rest.slice(1);
  }
}

/** Always in quotes, so that a column called DATE or ORDER works. */
export const quoteName = (parts: string[], engine?: Engine): string => {
  const sign = engine === "mysql" ? "`" : '"';
  return parts.map((p) => `${sign}${p.replaceAll(sign, sign + sign)}${sign}`).join(".");
};

/**
 * The same text for the same table. SQLite is case-insensitive; DuckDB folds ASCII A-Z only (keeping Ä and ä distinct).
 * Whether MySQL does for tables depends on its server, so there `Orders` and `orders` stay two tables. For a column, use `plainKey`.
 */
export const nameKey = (parts: string[], engine: Engine): string =>
  JSON.stringify(engine === "sqlite" ? parts.map((p) => p.toLowerCase()) : engine === "duckdb" ? parts.map(asciiLower) : parts);

/** The same text for the same column. DuckDB folds ASCII A-Z only; SQLite and MySQL are case-insensitive. */
export const plainKey = (name: string, engine: Engine): string =>
  engine === "duckdb" ? asciiLower(name) : engine === "sqlite" || engine === "mysql" ? name.toLowerCase() : name;

const ANY_CASE = /^[\p{L}_][\p{L}\p{N}_$#]*$/u;
const PLAIN: Record<Engine, RegExp> = { sqlite: ANY_CASE, duckdb: ANY_CASE, mysql: ANY_CASE, oracle: /^[A-Z_][A-Z0-9_$#]*$/, snowflake: /^[A-Z_][A-Z0-9_$#]*$/, postgres: /^[a-z_][a-z0-9_$#]*$/ };

/** The name as a person writes it, with quotes only where SQL needs them. */
export const showName = (parts: string[], engine: Engine): string => parts.map((p) => (PLAIN[engine].test(p) ? p : quoteName([p], engine))).join(".");

/** Text from a mapping or a database must not control the terminal, or end a comment in SQL. */
export const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
