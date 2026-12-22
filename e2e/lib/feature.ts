import { type Problem, refund } from "./problems.ts";

/** What someone writes into `inputs/requirements.md`. Exact enough that the merged code can be checked. */
const BRIEF = `# Requirements Brief: discount on invoices

## 1. Business Goal & Problem Statement
Shop staff want to give a customer a percentage off a whole invoice. Today they work it out by hand and make rounding mistakes.

## 2. Where It Fits Today
- **Affected parts:** \`total(lines)\` in \`src/invoice.ts\`. It returns integer cents. No other code calls it yet.
- **Depends on:** nothing outside this repository.

## 3. Expected Behaviour
- \`total(lines, discountPercent)\` returns the invoice total in cents with the discount taken off. The second argument is optional.
- The discount applies to the sum of the lines with a positive amount. Refund lines (negative amounts) are subtracted in full afterwards.
- Half a cent is rounded up: 2.5 cents become 3.
- A percentage below 0 or above 100 throws a \`RangeError\`. 0 and 100 are allowed, and so are fractions such as 12.5.
- Example: lines "10.00" and "-5.00" with 10 percent give 400.
- **What must not change:** \`total(lines)\` without a discount returns what it returns today.

## 4. Non-Functional Requirements, SLAs & Constraints
No special needs. No personal data. No new dependencies.

## 5. Acceptance Criteria (Definition of Done)
- [ ] Every rule in section 3 has a test in \`tests/\`.
`;

/** A feature for a full initiative. The parts below \`probe\` are what the stand-in agents produce at each stage. */
export interface Feature extends Problem {
  brief: string;
  title: string;
}

const DISCOUNT = `/** The part of \`cents\` left after a discount, with half a cent rounded up. */
export function discounted(cents: number, percent: number): number {
  if (!(percent >= 0 && percent <= 100)) throw new RangeError(\`Discount must be from 0 to 100 percent, got \${percent}\`);
  return Math.floor((cents * (100 - percent)) / 100 + 0.5);
}
`;

export const discount: Feature = {
  title: "Discount on invoices",
  brief: BRIEF,
  request: "SHOP-7",
  source: "src/invoice.ts",
  test: "tests/invoice.test.ts",
  files: { ...refund.files, ...refund.good },
  half: {},
  good: {
    "src/discount.ts": DISCOUNT,
    "tests/discount.test.ts": `import { expect, test } from "bun:test";
import { discounted } from "../src/discount.ts";

test("takes a percentage off and rounds half a cent up", () => {
  expect([discounted(1000, 10), discounted(5, 50), discounted(1000, 0), discounted(1000, 100), discounted(1000, 12.5)]).toEqual([900, 3, 1000, 0, 875]);
});

test("rejects percentages outside 0 to 100", () => {
  for (const percent of [-1, 101, Number.NaN]) expect(() => discounted(1000, percent)).toThrow(RangeError);
});
`,
    "src/invoice.ts": `import { discounted } from "./discount.ts";
import { type Cents, toCents } from "./money.ts";

export interface Line {
  description: string;
  /** Decimal string as it arrives from the shop, negative for a refund: "-5.50" */
  amount: string;
}

export function total(lines: Line[], discountPercent = 0): Cents {
  const amounts = lines.map((line) => toCents(line.amount));
  const sum = (part: Cents[]) => part.reduce((a, b) => a + b, 0);
  return discounted(sum(amounts.filter((a) => a > 0)), discountPercent) + sum(amounts.filter((a) => a < 0));
}
`,
    "tests/invoice.test.ts": `${refund.good["tests/invoice.test.ts"]}
test("takes a discount off everything but refunds", () => {
  const lines = [{ description: "Mug", amount: "10.00" }, { description: "Refund", amount: "-5.00" }];
  expect([total(lines), total(lines, 10)]).toEqual([500, 400]);
  expect(() => total(lines, 101)).toThrow(RangeError);
});
`,
  },
  probe: `import { total } from "./src/invoice.ts";
const t = (percent, ...amounts) => { try { return total(amounts.map((amount) => ({ description: "x", amount })), percent); } catch (e) { return e instanceof RangeError ? "RangeError" : String(e); } };
console.log(JSON.stringify([t(undefined, "12.30", "-5.50"), t(10, "10.00"), t(10, "10.00", "-5.00"), t(50, "0.05"), t(12.5, "10.00"), t(0, "10.00"), t(100, "10.00", "-1.00"), t(101, "10.00"), t(-1, "10.00")]))`,
  want: [680, 900, 400, 3, 875, 1000, -100, "RangeError", "RangeError"],
};
