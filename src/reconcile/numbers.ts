/** Exact decimal numbers as text: `0.50`, `.5` and `5E-1` are the same, and nothing is rounded to a float. */

export interface Decimal {
  digits: bigint;
  /** How many of the digits are behind the point. */
  scale: number;
}

export function readDecimal(text: string): Decimal | undefined {
  const match = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?\s*$/.exec(text);
  if (!match || !(match[2] || match[3])) return undefined;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  let digits = BigInt(whole + fraction);
  let scale = fraction.length - Number(exponent);
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  while (scale > 0 && digits % 10n === 0n) {
    digits /= 10n;
    scale--;
  }
  return { digits: sign === "-" ? -digits : digits, scale };
}

/** Both numbers with the same scale. */
export function align(a: Decimal, b: Decimal): { a: bigint; b: bigint; scale: number } {
  const scale = Math.max(a.scale, b.scale);
  const raise = (d: Decimal) => d.digits * 10n ** BigInt(scale - d.scale);
  return { a: raise(a), b: raise(b), scale };
}

export const abs = (n: bigint): bigint => (n < 0n ? -n : n);

export function sameNumber(a: Decimal, b: Decimal, tolerance = 0): boolean {
  const both = align(a, b);
  const allowed = readDecimal(String(tolerance)) ?? { digits: 0n, scale: 0 };
  const limit = align({ digits: abs(both.a - both.b), scale: both.scale }, allowed);
  return limit.a <= limit.b;
}

export function writeDecimal({ digits, scale }: Decimal): string {
  const text = abs(digits).toString().padStart(scale + 1, "0");
  return `${digits < 0n ? "-" : ""}${scale === 0 ? text : `${text.slice(0, -scale)}.${text.slice(-scale)}`}`;
}

export function add(a: Decimal, b: Decimal): Decimal {
  const both = align(a, b);
  return { digits: both.a + both.b, scale: both.scale };
}
