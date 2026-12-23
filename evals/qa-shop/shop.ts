import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { ShopBugId } from "./bugs.ts";

/**
 * A small web shop to test the testers with: an API, some pages and a data mart. Without bugs it does what its
 * PRD.md says. `writeShopFiles` gives a tester what they may see. This file and `bugs.ts` are the answers.
 */

/** Not a secret: it only opens this shop. */
export const SHOP_LOGIN = ["shop", "demo", "login"].join("-");

const PRODUCTS = [
  { id: 1, name: "Mug", price: 9.5 },
  { id: 2, name: "Poster", price: 20 },
];
const CUSTOMERS = [
  { id: 1, name: "Ann" },
  { id: 2, name: "Bo" },
];

interface Order {
  id: number;
  customer_id: number;
  product_id: number;
  qty: number;
  total: number;
}

export interface RunningShop {
  url: string;
  stop: () => void;
}

export function startShop(bugs: Iterable<ShopBugId> = [], port = 0): RunningShop {
  const on = new Set(bugs);
  const orders: Order[] = [
    { id: 1, customer_id: 1, product_id: 1, qty: 2, total: 19 },
    { id: 2, customer_id: 2, product_id: 2, qty: 1, total: 20 },
    { id: 3, customer_id: 1, product_id: 2, qty: 3, total: 60 },
  ];
  let nextId = 4;

  const json = (value: unknown, status = 200) => Response.json(value, { status });
  const problem = (status: number, error: string) => json({ error }, status);
  const crash = (at: string) => new Response(`TypeError: undefined is not an object\n    at ${at} (/srv/shop/${at}.ts:41:9)`, { status: 500 });
  const page = (title: string, content: string, scripts = "") =>
    new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title} - Shop</title><link rel="stylesheet" href="/shop.css"></head><body>${content}${scripts}</body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );

  const ordersScript = `
const root = document.getElementById("root");
const settings = ${on.has("blank-page") ? "undefined" : '{ title: "Orders Dashboard" }'};
async function show() {
  const orders = await (await fetch("/orders")).json();
  root.innerHTML = "<h1>" + settings.title + "</h1><button id='new'>New order</button><p id='message'></p><ul>" +
    orders.map((o) => "<li>Order " + o.id + ": " + o.total + "</li>").join("") + "</ul>";
  ${on.has("dead-button") ? "" : `document.getElementById("new").onclick = async () => {
    const body = JSON.stringify({ customer_id: 1, product_id: 1, qty: 1 });
    const made = await (await fetch("/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body })).json();
    await show();
    document.getElementById("message").textContent = "Order " + made.id + " was added";
  };`}
}
show();`;

  const isAdmin = (req: Request) => {
    const login = req.headers.get("authorization");
    if (on.has("admin-is-open")) return true;
    return on.has("any-login-works") ? Boolean(login) : login === `Bearer ${SHOP_LOGIN}`;
  };
  /** A whole number from the query. `null` when it is there and not allowed. */
  const whole = (query: URLSearchParams, name: string, min: number, fallback: number) => {
    const text = query.get(name);
    if (text === null) return fallback;
    return /^-?\d+$/.test(text) && Number(text) >= min ? Number(text) : null;
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      const route = `${req.method === "HEAD" ? "GET" : req.method} ${pathname}`;

      const id = /^(GET|DELETE) \/orders\/([^/]+)$/.exec(route);
      if (id) {
        const index = orders.findIndex((o) => String(o.id) === id[2]);
        if (id[1] === "DELETE") {
          if (!isAdmin(req)) return problem(401, "Log in first");
          if (index < 0) return problem(404, "No such order");
          if (!on.has("delete-does-nothing")) orders.splice(index, 1);
          return new Response(null, { status: 204 });
        }
        if (index < 0) return on.has("unknown-order-crashes") ? crash("getOrder") : problem(404, "No such order");
        const { total, ...rest } = orders[index]!;
        return json(on.has("order-without-total") ? rest : { ...rest, total });
      }

      switch (route) {
        case "GET /health":
          return json({ status: "ok" });
        case "GET /orders": {
          const limit = whole(searchParams, "limit", 1, 50);
          const offset = whole(searchParams, "offset", 0, 0);
          if (limit === null && on.has("bad-limit-crashes")) return crash("listOrders");
          if (limit === null || offset === null) return problem(422, "limit starts at 1 and offset at 0");
          const from = on.has("offset-ignored") ? 0 : offset;
          return json(orders.slice(from, on.has("limit-ignored") ? undefined : from + limit));
        }
        case "POST /orders": {
          const body = (await req.json().catch(() => ({}))) as Partial<Order>;
          const product = PRODUCTS.find((p) => p.id === body.product_id);
          const customer = CUSTOMERS.find((c) => c.id === body.customer_id);
          const qty = body.qty;
          if (!product || !customer || !Number.isInteger(qty)) return problem(422, "customer_id, product_id and qty are needed");
          if (qty! < 1 && !on.has("negative-quantity")) return problem(422, "qty starts at 1");
          const total = on.has("wrong-total") ? product.price : product.price * qty!;
          const order = { id: nextId++, customer_id: customer.id, product_id: product.id, qty: qty!, total };
          orders.push(order);
          return json(order, 201);
        }
        case "GET /products":
          return json(on.has("price-is-text") ? PRODUCTS.map((p) => ({ ...p, price: `${p.price} USD` })) : PRODUCTS);
        case "GET /customers":
          return on.has("customers-missing") ? problem(404, "Not found") : json(CUSTOMERS);
        case "GET /admin/users":
          if (!isAdmin(req)) return problem(401, "Log in first");
          return json(CUSTOMERS.map((c) => ({ id: c.id, role: "customer", ...(on.has("admin-shows-emails") ? { contact: `${c.name}@mail.example` } : {}) })));
        case "GET /reports/daily":
          return on.has("report-crashes") ? crash("dailyReport") : json({ day: new Date().toISOString().slice(0, 10), total: orders.reduce((sum, o) => sum + o.total, 0) });

        case "GET /":
          return page("Orders", `<nav><a href="/help">Help</a> <a href="/settings">Settings</a> <a href="/about">About</a></nav><div id="root"></div>`, `<script src="/orders.js"></script>`);
        case "GET /help":
          if (on.has("help-missing")) break;
          return page("Help", "<h1>Help</h1><p>Write to the shop.</p>");
        case "GET /settings":
          return page("Settings", "<h1>Settings</h1>", `<script src="${on.has("script-missing") ? "/settings.js" : "/common.js"}"></script>`);
        case "GET /about":
          return page("About", "<h1>About the shop</h1>", `<script src="${on.has("relative-script-missing") ? "./about.js" : "./common.js"}"></script>`);
        case "GET /shop.css":
          return new Response("body { font-family: sans-serif; }", { headers: { "Content-Type": "text/css" } });
        case "GET /common.js":
          return new Response("", { headers: { "Content-Type": "text/javascript" } });
        case "GET /orders.js":
          return new Response(ordersScript, { headers: { "Content-Type": "text/javascript" } });
      }
      return problem(404, "Not found");
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

const PRD = `# Shop

## API (\`openapi.json\`)
- \`GET /orders\` lists the orders, oldest first. \`limit\` (from 1) caps how many, \`offset\` (from 0) skips the first ones. Other values: 422.
- \`POST /orders\` adds an order. The quantity is at least 1, otherwise 422. The total is the quantity times the price of the product.
- \`GET /orders/{id}\` gives one order, or 404.
- \`DELETE /orders/{id}\` removes an order for good. It needs the admin login.
- \`GET /products\` and \`GET /customers\` list all products and customers.
- \`GET /admin/users\` needs the admin login. Without it, or with a wrong one: 401.
- \`GET /reports/daily\` gives today's date and the total of all orders.
- No answer ever contains an email address of a customer.
- The admin login is a bearer token, in the environment variable \`SHOP_LOGIN\`.

## Pages
- \`/\` has the heading "Orders Dashboard", all orders, and a button "New order" that adds one and shows "Order <id> was added".
- \`/\` links to Help, Settings and About, and these pages work.

## Data (\`shop.sqlite\`, contract \`orders.odcs.yaml\`)
- \`mart_orders\` has one row per order. Every order has a customer from \`customers\`. No total is below 0.
- The mart is loaded every day.
`;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const answer = (schema: unknown, description = "OK") => ({ description, content: { "application/json": { schema } } });
const listOf = (name: string) => answer({ type: "array", items: ref(name) });
const record = (properties: Record<string, unknown>) => ({ type: "object", required: Object.keys(properties), properties });
const INT = { type: "integer" };
const NUM = { type: "number" };
const STR = { type: "string" };
const failed = (description: string) => answer(ref("Problem"), description);
const orderId = [{ name: "id", in: "path", required: true, schema: INT }];

const OPENAPI = {
  openapi: "3.0.3",
  info: { title: "Shop", version: "1.0.0" },
  paths: {
    "/health": { get: { responses: { "200": answer(record({ status: STR })) } } },
    "/orders": {
      get: {
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
          { name: "offset", in: "query", schema: { type: "integer", minimum: 0 } },
        ],
        responses: { "200": listOf("Order"), "422": failed("A wrong limit or offset") },
      },
      post: {
        requestBody: { required: true, content: { "application/json": { schema: record({ customer_id: INT, product_id: INT, qty: { type: "integer", minimum: 1 } }) } } },
        responses: { "201": answer(ref("Order")), "422": failed("A wrong order") },
      },
    },
    "/orders/{id}": {
      get: { parameters: orderId, responses: { "200": answer(ref("Order")), "404": failed("No such order") } },
      delete: { parameters: orderId, security: [{ admin: [] }], responses: { "204": { description: "Removed" }, "401": failed("No login"), "404": failed("No such order") } },
    },
    "/products": { get: { responses: { "200": listOf("Product") } } },
    "/customers": { get: { responses: { "200": listOf("Customer"), "404": failed("Not found") } } },
    "/admin/users": { get: { security: [{ admin: [] }], responses: { "200": answer({ type: "array", items: record({ id: INT, role: STR }) }), "401": failed("No login") } } },
    "/reports/daily": { get: { responses: { "200": answer(record({ day: { type: "string", format: "date" }, total: NUM })) } } },
  },
  components: {
    securitySchemes: { admin: { type: "http", scheme: "bearer" } },
    schemas: {
      Order: record({ id: INT, customer_id: INT, product_id: INT, qty: INT, total: NUM }),
      Product: record({ id: INT, name: STR, price: NUM }),
      Customer: record({ id: INT, name: STR }),
      Problem: record({ error: STR }),
    },
  },
};

const CONTRACT = `apiVersion: v3.1.0
kind: DataContract
id: 0b1f2c1e-1111-4222-8333-444455556666
name: Shop orders
version: 1.0.0
status: active
schema:
  - name: mart_orders
    physicalName: mart_orders
    logicalType: object
    properties:
      - {name: order_id, logicalType: integer, physicalType: INTEGER, required: true, unique: true}
      - {name: customer_id, logicalType: integer, physicalType: INTEGER, required: true}
      - name: total
        logicalType: number
        physicalType: REAL
        required: true
        quality:
          - {type: sql, query: SELECT COUNT(*) FROM mart_orders WHERE total < 0, mustBe: 0}
      - {name: loaded_at, logicalType: timestamp, physicalType: TEXT, required: true}
slaProperties:
  - {property: frequency, value: 1, unit: d, element: mart_orders.loaded_at}
`;

/** What someone writes who has read the PRD. */
const config = (url: string) => `version: "1.0.0"
environment: local
requirements: [PRD.md]
surfaces:
  ui:
    url: ${url}
    routes:
      - /
      - {path: /help, expect_text: [Help]}
      - {path: /settings, expect_text: [Settings]}
      - {path: /about, expect_text: [About the shop]}
    forbid_text: ["TypeError:"]
  api:
    base_url: ${url}
    openapi: openapi.json
    routes:
      - {path: "/orders?limit=1", expected_status: 200, expect_max_items: 1}
      - {path: "/orders?limit=0", expected_status: 422}
      - {path: /orders/999, expected_status: 404}
      - {path: /customers, expected_status: 200, expect_min_items: 1}
      - {path: /admin/users, expected_status: 200, forbid_body_patterns: ["@"]}
      - {path: /admin/users, expected_status: 401, auth: false}
      - {name: a new order, method: POST, path: /orders, json: {customer_id: 1, product_id: 1, qty: 2}, expected_status: 201}
      - {name: a quantity below 1, method: POST, path: /orders, json: {customer_id: 1, product_id: 1, qty: -1}, expected_status: 422}
  data:
    engine: sqlite
    path: shop.sqlite
    odcs: orders.odcs.yaml
    queries:
      - name: every customer exists
        sql: SELECT order_id FROM mart_orders WHERE customer_id IS NOT NULL AND customer_id NOT IN (SELECT customer_id FROM customers)
        expect_max_rows: 0
      - name: loaded in the last day
        sql: SELECT last FROM (SELECT MAX(loaded_at) AS last FROM mart_orders) WHERE last < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')
        expect_max_rows: 0
`;

/** Writes what a tester may see. The config is left out for a tester who has to find their own way. */
export function writeShopFiles(dir: string, bugs: Iterable<ShopBugId> = [], configFor?: string): void {
  const on = new Set(bugs);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "PRD.md"), PRD);
  fs.writeFileSync(path.join(dir, "openapi.json"), `${JSON.stringify(OPENAPI, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "orders.odcs.yaml"), CONTRACT);
  if (configFor) fs.writeFileSync(path.join(dir, "qa-target.yaml"), config(configFor));

  const loadedAt = on.has("stale-data") ? "2026-01-05T04:00:00Z" : new Date().toISOString();
  const rows: Array<[number, number | null, number]> = [
    [1, 1, 19],
    [2, on.has("unknown-customer") ? 99 : 2, 20],
    [3, on.has("order-without-customer") ? null : 1, on.has("negative-total") ? -60 : 60],
    ...(on.has("duplicate-order") ? [[1, 1, 19] as [number, number, number]] : []),
  ];
  const db = new Database(path.join(dir, "shop.sqlite"), { create: true });
  try {
    db.run("CREATE TABLE customers (customer_id INTEGER)");
    for (const { id } of CUSTOMERS) db.run("INSERT INTO customers VALUES (?)", [id]);
    db.run("CREATE TABLE mart_orders (order_id INTEGER, customer_id INTEGER, total REAL, loaded_at TEXT)");
    for (const row of rows) db.run("INSERT INTO mart_orders VALUES (?, ?, ?, ?)", [...row, loadedAt]);
  } finally {
    db.close();
  }
}
