/**
 * The bugs that can be switched on in the test shop. Each one breaks a sentence in the shop's PRD.md, so a
 * tester who sees only that file, the API description and the running shop is able to find it.
 *
 * `byFlags`: `qa run` finds it with only addresses and files. `byConfig`: it finds it with `qa-target.yaml`,
 * which someone wrote from the PRD. Neither: the script cannot see it, and a tester has to try things out.
 */
export interface ShopBug {
  id: string;
  surface: "api" | "ui" | "data";
  what: string;
  byFlags?: true;
  byConfig?: true;
}

export const SHOP_BUGS = [
  { id: "bad-limit-crashes", surface: "api", what: "GET /orders?limit=0 answers 500 instead of 422", byFlags: true, byConfig: true },
  { id: "limit-ignored", surface: "api", what: "GET /orders?limit=1 gives all orders", byConfig: true },
  { id: "offset-ignored", surface: "api", what: "GET /orders?offset=1 starts at the first order again" },
  { id: "negative-quantity", surface: "api", what: "POST /orders accepts a quantity of -1", byConfig: true },
  { id: "wrong-total", surface: "api", what: "A new order costs the price of one item, whatever the quantity" },
  { id: "unknown-order-crashes", surface: "api", what: "GET /orders/999 answers 500 instead of 404", byFlags: true, byConfig: true },
  { id: "order-without-total", surface: "api", what: "GET /orders/1 has no 'total'", byFlags: true, byConfig: true },
  { id: "delete-does-nothing", surface: "api", what: "DELETE /orders/1 answers 204 and the order is still there" },
  { id: "price-is-text", surface: "api", what: "GET /products gives the price as '9.5 USD'", byFlags: true, byConfig: true },
  { id: "customers-missing", surface: "api", what: "GET /customers answers 404", byFlags: true, byConfig: true },
  { id: "admin-is-open", surface: "api", what: "GET /admin/users works without a login", byFlags: true, byConfig: true },
  { id: "any-login-works", surface: "api", what: "GET /admin/users accepts any login, also a wrong one", byFlags: true, byConfig: true },
  { id: "admin-shows-emails", surface: "api", what: "GET /admin/users shows the email addresses of customers", byConfig: true },
  { id: "report-crashes", surface: "api", what: "GET /reports/daily answers 500", byFlags: true, byConfig: true },
  { id: "blank-page", surface: "ui", what: "A script crashes on the orders page, which stays empty" },
  { id: "dead-button", surface: "ui", what: "The button 'New order' does nothing" },
  { id: "help-missing", surface: "ui", what: "The link to the help page answers 404", byConfig: true },
  { id: "script-missing", surface: "ui", what: "The settings page loads a script that does not exist", byConfig: true },
  { id: "relative-script-missing", surface: "ui", what: "The about page loads a script that does not exist, by a relative address", byConfig: true },
  { id: "duplicate-order", surface: "data", what: "Order 1 is in the mart twice", byFlags: true, byConfig: true },
  { id: "negative-total", surface: "data", what: "An order in the mart has a total below 0", byFlags: true, byConfig: true },
  { id: "order-without-customer", surface: "data", what: "An order in the mart has no customer", byFlags: true, byConfig: true },
  { id: "unknown-customer", surface: "data", what: "An order in the mart has a customer that does not exist", byConfig: true },
  { id: "stale-data", surface: "data", what: "The mart was last loaded weeks ago", byConfig: true },
] as const satisfies readonly ShopBug[];

export type ShopBugId = (typeof SHOP_BUGS)[number]["id"];
