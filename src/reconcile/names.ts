/** Names of tables and columns in a mapping, read as SQL reads them. */

export type Engine = "sqlite" | "oracle" | "snowflake";

const PART = /^(?:"((?:[^"\p{Cc}]|"")+)"|([\p{L}_][\p{L}\p{N}_$#]*))/u;

/** `sales.orders` as `["SALES", "ORDERS"]`. Without double quotes, Oracle and Snowflake read every name in upper case. */
export function parseName(text: string, engine: Engine): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (true) {
    const match = PART.exec(rest);
    if (!match) throw new Error(`'${text}' is not a name. Put a name with spaces or other signs in double quotes.`);
    parts.push(match[1]?.replaceAll('""', '"') ?? (engine === "sqlite" ? match[2]! : match[2]!.toUpperCase()));
    rest = rest.slice(match[0].length);
    if (rest === "") return parts;
    if (rest[0] !== ".") throw new Error(`'${text}' is not a name. Put a name with spaces or other signs in double quotes.`);
    rest = rest.slice(1);
  }
}

/** Always in quotes, so that a column called DATE or ORDER works. */
export const quoteName = (parts: string[]): string => parts.map((p) => `"${p.replaceAll('"', '""')}"`).join(".");

/** The same text for the same object. SQLite does not tell upper and lower case apart. */
export const nameKey = (parts: string[], engine: Engine): string => JSON.stringify(engine === "sqlite" ? parts.map((p) => p.toLowerCase()) : parts);

/** One name as `nameKey` compares it. */
export const plainKey = (name: string, engine: Engine): string => (engine === "sqlite" ? name.toLowerCase() : name);

/** The name as a person writes it, with quotes only where SQL needs them. */
export const showName = (parts: string[], engine: Engine): string =>
  parts.map((p) => ((engine === "sqlite" ? /^[\p{L}_][\p{L}\p{N}_$#]*$/u : /^[A-Z_][A-Z0-9_$#]*$/).test(p) ? p : quoteName([p]))).join(".");

/** Text from a mapping or a database must not control the terminal, or end a comment in SQL. */
export const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
