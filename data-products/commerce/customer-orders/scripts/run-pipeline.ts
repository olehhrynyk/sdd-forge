#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { buildCustomerOrdersDaily } from "../src/build-customer-orders-daily";
import { buildFreshnessReport, formatReport, parseWindow } from "../src/run-report";

let window;
try {
  window = parseWindow(process.argv.slice(2));
} catch (err) {
  console.error((err as Error).message);
  process.exit(2);
}

const dbPath = process.env.SDD_DB_PATH ?? path.resolve(import.meta.dir, "../data/warehouse.sqlite");
if (!fs.existsSync(dbPath)) {
  console.error("Local warehouse not found. Run `bun run seed` first.");
  process.exit(1);
}

const db = new Database(dbPath);
const start = performance.now();
try {
  try {
    buildCustomerOrdersDaily(db, window, process.env.CUSTOMER_EMAIL_SALT ?? "");
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
  try {
    console.log(formatReport(buildFreshnessReport(db, Math.round(performance.now() - start))));
  } catch (err) {
    console.error(`Freshness report unavailable: ${(err as Error).message}`);
    process.exitCode = 1;
  }
} finally {
  db.close();
}
