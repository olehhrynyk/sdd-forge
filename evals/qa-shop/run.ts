#!/usr/bin/env bun
/**
 * Measures how many of the shop's bugs a black-box tester finds, and how many it makes up.
 *
 *   bun run qa:shop                          the script, with one bug switched on at a time
 *   bun run qa:shop serve <dir> [bugs]       starts the shop for another tester, such as an agent with the skill
 *
 * `serve` puts only what a tester may see in <dir>, which should be outside this repository. `bugs` is `all`
 * (the default), `none`, or ids from bugs.ts. The tester may not read this folder: it has the answers.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBlackBoxQa, type QaRunOptions } from "../../src/black-box-qa.ts";
import type { QaFindingsReport } from "../../src/qa-findings.ts";
import { SHOP_BUGS, type ShopBugId } from "./bugs.ts";
import { SHOP_LOGIN, startShop, writeShopFiles } from "./shop.ts";

export type ShopTester = "flags" | "config";

/** Runs the script on a shop with these bugs: with only addresses and files, or with a config as well. */
export async function testShop(tester: ShopTester, bugs: ShopBugId[]): Promise<QaFindingsReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-shop-"));
  const shop = startShop(bugs);
  const before = process.env.SHOP_LOGIN;
  process.env.SHOP_LOGIN = SHOP_LOGIN;
  try {
    writeShopFiles(dir, bugs, tester === "config" ? shop.url : undefined);
    const options: QaRunOptions =
      tester === "config"
        ? { targetRoot: dir, authEnv: "SHOP_LOGIN", allowMutations: true, explicitEnvironment: "local" }
        : {
            targetRoot: dir,
            configOverride: {
              surfaces: {
                api: { base_url: shop.url, openapi: "openapi.json" },
                ui: { url: shop.url },
                data: { path: "shop.sqlite", odcs: "orders.odcs.yaml" },
              },
            },
          };
    return (await runBlackBoxQa({ ...options, writeReports: false, binaryProbe: () => null })).report;
  } finally {
    if (before === undefined) delete process.env.SHOP_LOGIN;
    else process.env.SHOP_LOGIN = before;
    shop.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The bugs that are found when each is the only one, so that no bug hides or reveals another. */
export async function foundBugs(tester: ShopTester): Promise<ShopBugId[]> {
  const found: ShopBugId[] = [];
  for (const bug of SHOP_BUGS) {
    if ((await testShop(tester, [bug.id])).summary.verified > 0) found.push(bug.id);
  }
  return found;
}

async function score(): Promise<number> {
  const results: Record<ShopTester, { found: ShopBugId[]; madeUp: string[] }> = {
    flags: { found: await foundBugs("flags"), madeUp: (await testShop("flags", [])).findings.map((f) => f.title) },
    config: { found: await foundBugs("config"), madeUp: (await testShop("config", [])).findings.map((f) => f.title) },
  };
  const mark = (tester: ShopTester, id: ShopBugId) => (results[tester].found.includes(id) ? "found" : "-").padEnd(8);
  console.log(`${"Bug".padEnd(26)}${"Flags".padEnd(8)}${"Config".padEnd(8)}What is wrong`);
  for (const bug of SHOP_BUGS) console.log(`${bug.id.padEnd(26)}${mark("flags", bug.id)}${mark("config", bug.id)}${bug.what}`);
  console.log(`${"Found".padEnd(26)}${`${results.flags.found.length}/${SHOP_BUGS.length}`.padEnd(8)}${results.config.found.length}/${SHOP_BUGS.length}`);
  const madeUp = [...results.flags.madeUp, ...results.config.madeUp];
  console.log(`Made up, on the shop without bugs: ${madeUp.length === 0 ? "none" : madeUp.join("; ")}`);
  return madeUp.length === 0 ? 0 : 1;
}

function serve(dir: string | undefined, which = "all"): number {
  const ids = SHOP_BUGS.map((bug) => bug.id);
  const bugs = which === "all" ? ids : which === "none" ? [] : ids.filter((id) => which.split(",").includes(id));
  if (!dir || (which !== "all" && which !== "none" && bugs.length !== which.split(",").length)) {
    console.error(`Usage: bun run qa:shop serve <dir> [all|none|id,id]\nBugs: ${ids.join(", ")}`);
    return 1;
  }
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    console.error(`'${dir}' is not empty. Give a new folder.`);
    return 1;
  }
  const shop = startShop(bugs);
  writeShopFiles(dir, bugs);
  console.log(`Shop with ${bugs.length} bug(s): ${shop.url}\nFiles for the tester: ${path.resolve(dir)}\nAdmin login: export SHOP_LOGIN=${SHOP_LOGIN}\nCtrl+C stops it.`);
  return 0;
}

if (import.meta.main) {
  const [command, dir, which] = process.argv.slice(2);
  if (command === "serve") {
    const code = serve(dir, which);
    if (code !== 0) process.exit(code);
  } else process.exit(await score());
}
