import { describe, expect, test } from "bun:test";
import { SHOP_BUGS, type ShopBug } from "../evals/qa-shop/bugs.ts";
import { foundBugs, testShop, type ShopTester } from "../evals/qa-shop/run.ts";

/**
 * How good the black-box QA script is, on a shop with known bugs. When it learns to find another one, or loses
 * one, bugs.ts has to say so too: that file is the honest list of what the script can and cannot see.
 */
describe("black-box QA on the test shop", () => {
  const testers: Array<[ShopTester, (bug: ShopBug) => boolean]> = [
    ["flags", (bug) => bug.byFlags === true],
    ["config", (bug) => bug.byConfig === true],
  ];
  for (const [tester, finds] of testers) {
    test(`with ${tester}: finds exactly the bugs it should`, async () => {
      expect(await foundBugs(tester)).toEqual(SHOP_BUGS.filter(finds).map((bug) => bug.id));
    });

    test(`with ${tester}: makes up no bug on the shop without any`, async () => {
      const report = await testShop(tester, []);
      expect(report.findings).toEqual([]);
      expect(report.skippedSurfaces.filter((s) => s.required)).toEqual([]);
      expect(report.surfacesEvaluated).toEqual(["api", "ui", "data"]);
    });
  }

  test("says that it did not see the page that scripts fill in", async () => {
    const report = await testShop("config", ["blank-page"]);
    expect(report.skippedSurfaces.some((s) => s.surface === "ui" && s.reason.startsWith("Scripts fill in all or part of /,"))).toBe(true);
  });
});
