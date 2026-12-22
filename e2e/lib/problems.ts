/** A small bug, a half-fix that passes its own test, and a correct fix. */
export interface Problem {
  request: string;
  source: string;
  test: string;
  files: Record<string, string>;
  half: Record<string, string>;
  good: Record<string, string>;
  /** Prints a JSON array when run in the repository; `want` is what a correct fix prints. */
  probe: string;
  want: unknown[];
}

const PACKAGE = {
  "package.json": `{ "name": "shop", "private": true, "type": "module", "scripts": { "test": "bun test" } }\n`,
  "bun.lock": "",
  "README.md": "# Shop\n",
};

const money = (body: string) => `/** Amounts are integer cents everywhere inside this library. */
export type Cents = number;

export function toCents(amount: string): Cents {
  const [whole, fraction = ""] = amount.split(".");
${body}
}
`;
const INVOICE = `import { type Cents, toCents } from "./money.ts";

export interface Line {
  description: string;
  /** Decimal string as it arrives from the shop, negative for a refund: "-5.50" */
  amount: string;
}

export function total(lines: Line[]): Cents {
  return lines.reduce((sum, line) => sum + toCents(line.amount), 0);
}
`;
const INVOICE_TEST = `import { expect, test } from "bun:test";
import { total } from "../src/invoice.ts";

test("adds up lines", () => {
  expect(total([{ description: "Mug", amount: "12.30" }, { description: "Pen", amount: "1.05" }])).toBe(1335);
});
`;
const refundTest = (...cases: Array<[string, number]>) => `${INVOICE_TEST}
test("subtracts refund lines", () => {
${cases.map(([amount, cents]) => `  expect(total([{ description: "Refund", amount: "${amount}" }])).toBe(${cents});`).join("\n")}
});
`;
const CENTS = `Number(fraction.padEnd(2, "0").slice(0, 2))`;

/** The half-fix still gets -0.50 wrong: "-0" is not below zero. */
export const refund: Problem = {
  request: "DATA-42: The total is wrong when an invoice contains a refund. A single refund line of -5.50 gives -4.50.",
  source: "src/money.ts",
  test: "tests/invoice.test.ts",
  files: { ...PACKAGE, "src/money.ts": money(`  return Number(whole) * 100 + ${CENTS};`), "src/invoice.ts": INVOICE, "tests/invoice.test.ts": INVOICE_TEST },
  half: {
    "src/money.ts": money(`  const units = Number(whole);\n  const cents = ${CENTS};\n  return units < 0 ? units * 100 - cents : units * 100 + cents;`),
    "tests/invoice.test.ts": refundTest(["-5.50", -550]),
  },
  good: {
    "src/money.ts": money(`  const cents = ${CENTS};\n  return Number(whole) * 100 + (whole.startsWith("-") ? -cents : cents);`),
    "tests/invoice.test.ts": refundTest(["-5.50", -550], ["-0.50", -50]),
  },
  probe: `import { total } from "./src/invoice.ts"; console.log(JSON.stringify(["-5.50", "-0.50", "-0.05", "12.30"].map((amount) => total([{ description: "x", amount }]))))`,
  want: [-550, -50, -5, 1230],
};

const slug = (body: string) => `/** Turns a product title into the last part of its web address. */
export function slug(title: string): string {
  return ${body};
}
`;
const slugTest = (extra = "") => `import { expect, test } from "bun:test";
import { slug } from "../src/slug.ts";

test("makes a slug", () => {
  expect(slug("Summer Sale")).toBe("summer-sale");
});
${extra}`;

/** The half-fix still leaves two dashes for three spaces. The request describes the fault without calling it one. */
export const dashes: Problem = {
  request: `DATA-42: The slug of a title with two spaces between words has two dashes. "Big  Sale" gives "big--sale".`,
  source: "src/slug.ts",
  test: "tests/slug.test.ts",
  files: { ...PACKAGE, "src/slug.ts": slug(`title.trim().toLowerCase().replace(/[^a-z0-9]/g, "-")`), "tests/slug.test.ts": slugTest() },
  half: {
    "src/slug.ts": slug(`title.trim().toLowerCase().replace(/[^a-z0-9]/g, "-").replaceAll("--", "-")`),
    "tests/slug.test.ts": slugTest(`\ntest("has one dash for two spaces", () => {\n  expect(slug("Big  Sale")).toBe("big-sale");\n});\n`),
  },
  good: {
    "src/slug.ts": slug(`title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")`),
    "tests/slug.test.ts": slugTest(
      `\ntest("has one dash between words, whatever separates them", () => {\n  for (const title of ["Big  Sale", "Big    Sale", "Big - Sale", "Big & Sale"]) expect(slug(title)).toBe("big-sale");\n});\n`,
    ),
  },
  probe: `import { slug } from "./src/slug.ts"; console.log(JSON.stringify(["Big  Sale", "Big   Sale", "Summer Sale"].map(slug)))`,
  want: ["big-sale", "big-sale", "summer-sale"],
};
