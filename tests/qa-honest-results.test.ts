import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBlackBoxQa, type QaRunOptions, type QaTargetConfig } from "../src/black-box-qa.ts";
import { qaStrictExitCode, readSanitizedQaFindingsReport, renderQaFindingsMarkdown } from "../src/qa-findings.ts";
import { runQaCli } from "../src/qa-cli.ts";

const dirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Handler = (req: Request, url: URL) => Response | Promise<Response>;
function serve(handler: Handler): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => handler(req, new URL(req.url)) });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}
function folder(files: Record<string, unknown> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-honest-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}
async function run(surfaces: QaTargetConfig["surfaces"], opts: { files?: Record<string, unknown>; budgets?: QaTargetConfig["budgets"]; dir?: string } & Partial<QaRunOptions> = {}) {
  const { files, budgets, dir, ...options } = opts;
  const { report } = await runBlackBoxQa({
    targetRoot: dir ?? folder(files),
    configOverride: { surfaces, budgets },
    writeReports: false,
    binaryProbe: () => null,
    ...options,
  });
  const asked = report.skippedSurfaces.filter((s) => s.required).map((s) => s.reason);
  const notes = report.skippedSurfaces.filter((s) => !s.required).map((s) => s.reason);
  return { report, titles: report.findings.map((f) => f.title), asked, notes, strict: qaStrictExitCode(report) };
}

const json = (value: unknown, status = 200) => Response.json(value, { status });
const html = (body: string) => new Response(`<!doctype html><html><head><title>T</title></head><body>${body}</body></html>`, { headers: { "Content-Type": "text/html" } });
const answer = (schema: unknown) => ({ "200": { description: "ok", content: { "application/json": { schema } } } });
const spec = (paths: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ openapi: "3.0.3", info: { title: "T", version: "1" }, paths, ...more });
const OK = { "200": { description: "ok" } };

describe("a run never looks better than it was", () => {
  test("nothing configured, or a target without a check, is not a pass", async () => {
    const nothing = await run({});
    expect(nothing.strict).toBe(2);
    expect(nothing.report.checks?.total).toBe(0);

    const dir = folder();
    new Database(path.join(dir, "a.sqlite"), { create: true }).run("CREATE TABLE t (id INTEGER)");
    const data = await run({ data: { path: "a.sqlite" } }, { dir });
    expect(data.strict).toBe(2);
    expect(data.report.surfacesEvaluated).toEqual([]);
    expect(data.asked).toEqual(["No check ran here: the config names a target, and nothing to check on it."]);
  });

  test("an API description that is missing or unreadable is reported", async () => {
    const base_url = serve(() => json({}));
    const missing = await run({ api: { base_url, openapi: "nope.json", routes: [{ path: "/a" }] } });
    expect(missing.asked).toEqual(["The API description 'nope.json' was not used: the file does not exist."]);
    expect(missing.strict).toBe(2);
    const wrong = await run({ api: { base_url, openapi: "api.json" } }, { files: { "api.json": { hello: 1 } } });
    expect(wrong.asked[0]).toContain("it is not an OpenAPI file");
  });

  test("routes that cannot be called are listed, also when they are all there is", async () => {
    const base_url = serve(() => json({}));
    const paths = { "/a/{key}": { get: { parameters: [{ name: "key", in: "path", required: true }], responses: OK } }, "/a": { post: { responses: OK } } };
    const res = await run({ api: { base_url, openapi: "api.json" } }, { files: { "api.json": spec(paths) } });
    expect(res.strict).toBe(2);
    expect(res.notes.some((n) => n.includes("no known value") && n.includes("GET /a/{key}"))).toBe(true);
    expect(res.notes.some((n) => n.includes("change data") && n.includes("POST /a"))).toBe(true);
  });

  test("a used-up budget is no bug: it names what did not run", async () => {
    const base_url = serve(() => json({}));
    const paths = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`/r${i}`, { get: { responses: OK } }]));
    const files = { "api.json": spec(paths) };
    const cut = await run({ api: { base_url, openapi: "api.json" } }, { files, budgets: { max_requests: 5 } });
    expect(cut.titles).toEqual([]);
    expect(cut.report.checks).toEqual({ total: 5, bySurface: { api: 5 } });
    expect(cut.asked).toEqual(["7 check(s) did not run, because the limit of 5 requests was reached (budgets.max_requests): GET /r5, GET /r6, GET /r7, GET /r8, GET /r9 and 2 more."]);
    expect(cut.strict).toBe(2);
    expect((await run({ api: { base_url, openapi: "api.json" } }, { files })).strict).toBe(0);
  });

  test("a failure that could not be repeated is not called verified", async () => {
    const base_url = serve(() => new Response("no", { status: 500 }));
    const res = await run({ api: { base_url, routes: [{ path: "/a" }] } }, { budgets: { max_requests: 1 } });
    expect(res.report.findings.map((f) => [f.status, f.reproRuns])).toEqual([["flaky", 1]]);
    expect(res.asked[0]).toContain("failed once, not repeated");
  });

  test("a changing request without permission is untested, and never sent", async () => {
    let calls = 0;
    const base_url = serve(() => json({ calls: ++calls }));
    const res = await run({ api: { base_url, routes: [{ method: "POST", path: "/a", json: {} }] } });
    expect([res.titles, calls, res.strict]).toEqual([[], 0, 2]);
    expect(res.asked[0]).toContain("--allow-mutations");
  });

  test("a contract's promises that nothing checks are listed", async () => {
    const contract = "apiVersion: v3.1.0\nkind: DataContract\nid: a\nversion: 1.0.0\nstatus: active\nschema:\n  - name: t\n    properties:\n      - {name: id, logicalType: integer}\nslaProperties:\n  - {property: latency, value: 1, unit: d}\n";
    const dir = folder({ "c.odcs.yaml": contract });
    new Database(path.join(dir, "a.sqlite"), { create: true }).run("CREATE TABLE t (id INTEGER)");
    const res = await run({ data: { path: "a.sqlite", odcs: "c.odcs.yaml" } }, { dir });
    expect(res.notes).toEqual(["The contract promises latency 1 d, which was not checked. Add a query for it."]);
    expect(res.strict).toBe(0);
  });

  test("the reports, the exit codes and the read-only copy all say what was not tested", async () => {
    const dir = folder({ "ok.yaml": "surfaces: {}\n" });
    expect(await runQaCli(["run", "--root", dir, "--config", "ok.yaml", "--strict"])).toBe(2);
    expect(await runQaCli(["run", "--root", dir, "--config", "ok.yaml"])).toBe(0);
    const report = readSanitizedQaFindingsReport(path.join(dir, ".qa-reports/qa-findings.json"));
    expect(report.checks).toEqual({ total: 0, bySurface: {} });
    expect(report.skippedSurfaces[0]?.required).toBe(true);
    const markdown = renderQaFindingsMarkdown(report);
    expect(markdown).toContain("## Not Tested");
    expect(markdown).toContain("Nothing was tested, so there are no findings.");
  });
});

describe("a correct product is not blamed", () => {
  test("a text belongs to one page of the site, not to all of them", async () => {
    const url = serve((_, u) => html(u.pathname === "/" ? "<h1>Orders <b>today</b> &amp; more</h1>" : "<h1>Help</h1>"));
    const good = await run({ ui: { url, routes: ["/", "/help"], expect_text: ["Orders today & more"] } });
    expect([good.titles, good.strict]).toEqual([[], 0]);
    const bad = await run({ ui: { url, routes: ["/", { path: "/help", expect_text: ["Contact"] }], expect_text: ["Refunds"] } });
    expect(bad.titles.sort()).toEqual(["None of the 2 UI pages has the expected text 'Refunds'", "UI route '/help' missing expected text 'Contact'"]);
  });

  test("a text that a script may add is untested, not missing", async () => {
    const url = serve((_, u) => (u.pathname === "/app.js" ? new Response("", { headers: { "Content-Type": "text/javascript" } }) : html(`<div id="root"></div><script src="/app.js"></script>`)));
    const res = await run({ ui: { url, expect_text: ["Orders"] } });
    expect([res.titles, res.strict]).toEqual([[], 2]);
    expect(res.asked[0]).toContain("only a browser can tell");
  });

  test("words in a script are not words on the page", async () => {
    const url = serve(() => html(`<h1>Fine</h1><script>catch (e) { log("TypeError:") }</script>`));
    expect((await run({ ui: { url, forbid_text: ["TypeError:"] } })).titles).toEqual([]);
  });

  test("files: relative ones count, a page in place of a script is broken, and HEAD may be refused", async () => {
    const url = serve((req, u) => {
      if (u.pathname === "/shop/") return html(`<script src="ok.js"></script><script src="gone.js"></script><link href="spa.css"><img src="https://cdn.example/x.png">`);
      if (u.pathname === "/shop/ok.js") return req.method === "HEAD" ? new Response(null, { status: 405 }) : new Response("1", { headers: { "Content-Type": "text/javascript" } });
      return u.pathname === "/shop/spa.css" ? html("app") : new Response("", { status: 404 });
    });
    const res = await run({ ui: { url: `${url}/shop/` } });
    expect(res.titles.sort()).toEqual(["Broken static UI asset '/shop/gone.js' referenced from '/shop/'", "Broken static UI asset '/shop/spa.css' referenced from '/shop/'"]);
    expect(res.notes).toContain("Files from other hosts were not checked: cdn.example.");
  });

  test("keys are looked for in every item of a list, and an empty list proves nothing", async () => {
    const base_url = serve((_, u) => json(u.pathname === "/full" ? [{ id: 1 }, { id: 2 }] : u.pathname === "/half" ? [{ id: 1 }, {}] : []));
    const route = (p: string) => ({ api: { base_url, routes: [{ path: p, expect_json_keys: ["id"] }] } });
    expect((await run(route("/full"))).strict).toBe(0);
    expect((await run(route("/half"))).titles).toEqual(["Missing JSON keys [id] on GET /half"]);
    expect((await run(route("/none"))).asked).toEqual(["GET /none gave an empty list, so its fields (id) were not checked."]);
  });

  test("a long answer is not called broken JSON", async () => {
    const base_url = serve(() => json(Array.from({ length: 400 }, (_, id) => ({ id }))));
    const files = { "api.json": spec({ "/a": { get: { responses: answer({ type: "array" }) } } }) };
    const res = await run({ api: { base_url, openapi: "api.json" } }, { files, budgets: { max_artifact_bytes: 1024 } });
    expect(res.titles).toEqual([]);
    expect(res.asked[0]).toContain("longer than budgets.max_artifact_bytes");
  });
});

describe("the API description is really used", () => {
  const list = [{ id: 7, name: "a" }];
  const Item = { type: "object", required: ["id", "name", "secret"], properties: { id: { type: "integer" }, name: { type: "string", nullable: true }, secret: { type: "string", writeOnly: true } } };
  const one = [{ name: "id", in: "path", required: true, schema: { type: "integer" } }];
  const files = {
    "api.json": spec(
      { "/items": { get: { responses: { ...answer({ type: "array", items: { $ref: "#/components/schemas/Item" } }), "404": { description: "none" } } } }, "/items/{id}": { get: { parameters: one, responses: { ...answer({ $ref: "#/components/schemas/Item" }), "404": { description: "none" } } } } },
      { servers: [{ url: "/api/v1" }], components: { schemas: { Item } } },
    ),
  };
  const items = (get: (id: string) => Response, all: () => Response = () => json(list)) =>
    serve((_, u) => (u.pathname === "/api/v1/items" ? all() : u.pathname.startsWith("/api/v1/items/") ? get(u.pathname.slice(14)) : json({}, 404)));
  const api = (base_url: string) => run({ api: { base_url, openapi: "api.json" } }, { files });

  test("ids come from the list, null and write-only fields are understood, and the server path counts", async () => {
    const seen: string[] = [];
    const good = await api(items((id) => (seen.push(id), id === "7" ? json({ id: 7, name: null }) : json({}, 404))));
    expect([good.titles, good.strict, seen]).toEqual([[], 0, ["7", "999999999"]]);
  });

  test("a wrong shape, a 404 where the list should be, and a crash on an unknown id", async () => {
    expect((await api(items(() => json({ id: "7", name: "a" })))).titles).toEqual(["Response of GET /items/7 does not match the API description: id: must be an integer, not \"7\""]);
    expect((await api(items(() => json({}, 404), () => json({}, 404)))).titles).toEqual(["Unexpected HTTP 404 on GET /items"]);
    expect((await api(items((id) => (id === "7" ? json(list[0]) : json({}, 500))))).titles).toEqual(["Server error HTTP 500 on GET /items/999999999"]);
  });

  test("a base URL with a path keeps it", async () => {
    const base = items((id) => (id === "7" ? json(list[0]) : json({}, 404)));
    const res = await run({ api: { base_url: `${base}/api/v1`, openapi: "api.json", routes: [{ path: "/items", expected_status: 200 }, { path: "/api/v1/items/7" }] } }, { files });
    expect([res.titles, res.strict]).toEqual([[], 0]);
  });

  test("a schema that cannot be read is listed", async () => {
    const res = await run({ api: { base_url: serve(() => json({})), openapi: "api.json" } }, { files: { "api.json": spec({ "/a": { get: { responses: answer({ $ref: "other.yaml#/X" }) } } }) } });
    expect(res.notes.some((n) => n.includes("schema cannot be read") && n.includes("GET /a"))).toBe(true);
  });
});

describe("the login of --auth-env", () => {
  const LOGIN = ["demo", "login", "42"].join("-");
  const withLogin = async <T>(work: () => Promise<T>) => {
    process.env.QA_TEST_LOGIN = LOGIN;
    try {
      return await work();
    } finally {
      delete process.env.QA_TEST_LOGIN;
    }
  };
  const secured = (scheme: unknown) => ({ "api.json": spec({ "/me": { get: { security: [{ s: [] }], responses: OK } } }, { components: { securitySchemes: { s: scheme } } }) });

  test("goes out the way the API description says, and never into the report", async () => {
    const kinds: Array<[unknown, string, string]> = [
      [{ type: "http", scheme: "bearer" }, "authorization", `Bearer ${LOGIN}`],
      [{ type: "apiKey", in: "header", name: "X-Key" }, "x-key", LOGIN],
    ];
    for (const [scheme, header, value] of kinds) {
      const base_url = serve((req) => (req.headers.get(header) === value ? json({ echo: value }) : json({}, 401)));
      const res = await withLogin(() => run({ api: { base_url, openapi: "api.json", routes: [{ path: "/me", expected_status: 418 }] } }, { files: secured(scheme), authEnv: "QA_TEST_LOGIN" }));
      expect(res.titles).toEqual(["Unexpected HTTP 200 on GET /me"]);
      expect(res.asked).toEqual([]);
      expect(JSON.stringify(res.report)).not.toContain(LOGIN);
      expect(res.report.findings[0]?.repro.summary).toBe(`curl -i '${base_url}/me'`);
      expect(res.report.findings[0]?.repro.hint).toContain("Send the login in $QA_TEST_LOGIN in the header");
    }
  });

  test("a wrong login that works is a bug, and a refused right one is untested", async () => {
    const files = secured({ type: "http", scheme: "bearer" });
    const any = serve((req) => (req.headers.has("authorization") ? json({}) : json({}, 401)));
    expect((await run({ api: { base_url: any, openapi: "api.json" } }, { files })).titles).toEqual(["GET /me answers with a wrong login"]);
    const none = serve(() => json({}, 401));
    const refused = await withLogin(() => run({ api: { base_url: none, openapi: "api.json" } }, { files, authEnv: "QA_TEST_LOGIN" }));
    expect([refused.titles, refused.strict]).toEqual([[], 2]);
    expect(refused.asked[0]).toContain("The login was refused");
  });

  test("does not follow a redirect to another address", async () => {
    let leaked: string | null = null;
    const other = serve((req) => ((leaked = req.headers.get("authorization")), json({})));
    const base_url = serve(() => Response.redirect(`${other}/x`));
    await withLogin(() => run({ api: { base_url, routes: [{ path: "/me" }] } }, { authEnv: "QA_TEST_LOGIN" }));
    expect(leaked).toBeNull();
  });

  test("is not sent to a host that only the config names", async () => {
    const res = await withLogin(() =>
      runBlackBoxQa({
        targetRoot: folder(),
        configOverride: { allow_hosts: ["api.invalid"], surfaces: { api: { base_url: "https://api.invalid", routes: [] } } },
        allowNonLocal: true,
        authEnv: "QA_TEST_LOGIN",
        writeReports: false,
        binaryProbe: () => null,
      }),
    );
    expect(res.report.skippedSurfaces.some((s) => s.required && s.reason.includes("The login was not sent"))).toBe(true);
  });

  test("has to be the name of a variable that is set", async () => {
    const dir = folder();
    expect(await runQaCli(["run", "--root", dir, "--auth-env", "QA_TEST_NOT_SET"])).toBe(1);
    expect(await runQaCli(["run", "--root", dir, "--auth-env", LOGIN])).toBe(1);
  });
});
