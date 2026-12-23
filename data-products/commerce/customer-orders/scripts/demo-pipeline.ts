#!/usr/bin/env bun
/**
 * Builds the mart in the demos. They bring v0.1.0 of the product with them (`.demo-baseline/`), which builds one day with
 * `src/pipeline.ts`. `run-pipeline.ts` belongs to the product as it is today and does not know that file.
 */
import { Database } from "bun:sqlite";
import path from "node:path";
import { demoSalt } from "./demo-common.ts";

interface DemoPipeline {
  buildCustomerOrdersDaily(db: Database, runDateUtc: string, salt: string): unknown;
}

const root = path.resolve(import.meta.dir, "..");
const salt = demoSalt();
const { buildCustomerOrdersDaily } = (await import(path.join(root, "src/pipeline.ts"))) as DemoPipeline;
const db = new Database(path.join(root, "data/warehouse.sqlite"));
try {
  console.log(`Built mart_customer_orders_daily: ${JSON.stringify(buildCustomerOrdersDaily(db, process.env.RUN_DATE_UTC ?? "2026-12-09", salt))}`);
} finally {
  db.close();
}
