import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditHurlDirectorySafety,
  defaultBinaryProbe,
  executeSqlInReadOnlyTransaction,
  extractOpenApiGetRoutes,
  resolveConfinedRepoPath,
  runBlackBoxQa,
  validateDsnTargetHost,
  validateReadOnlySql,
} from "../src/black-box-qa.ts";
import { buildMinimalSubprocessEnv, callMcpToolSync } from "../src/mcp-client.ts";
import { parseStrictBooleanFlag, runQaCli } from "../src/qa-cli.ts";
import { readResponseBodyBounded, redactQaText, redactSensitiveObject } from "../src/qa-findings.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Black-Box QA Security & Correctness Hardening (Opus + Codex + Arena Audit)", () => {
  test("1. Postgres/MySQL enforce real READ ONLY transactions + unconditional ROLLBACK and block side-effecting SELECT functions", async () => {
    // Dangerous admin/side-effecting SELECT functions are blocked mechanically
    for (const badSql of [
      "SELECT pg_terminate_backend(12345)",
      "SELECT setval('orders_id_seq', 999)",
      "SELECT pg_advisory_lock(42)",
      "SELECT lo_unlink(1234)",
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT dblink('dbname=prod', 'DELETE FROM users')",
    ]) {
      expect(validateReadOnlySql(badSql).ok).toBe(false);
    }

    // 1a. Client with `begin()` executes SET TRANSACTION READ ONLY and forces ROLLBACK via sentinel
    const executedWithBegin: string[] = [];
    let transactionRolledBack = false;
    const rows1 = await executeSqlInReadOnlyTransaction(
      {
        async unsafe(q) {
          executedWithBegin.push(q);
          return [];
        },
        async begin(fn) {
          try {
            return await fn({
              async unsafe(q) {
                executedWithBegin.push(q);
                return [{ cnt: 5 }];
              },
            });
          } catch (err) {
            transactionRolledBack = true;
            throw err;
          }
        },
        async close() {},
      },
      "postgres",
      "SELECT COUNT(*) AS cnt FROM orders",
    );
    expect(rows1).toEqual([{ cnt: 5 }]);
    expect(transactionRolledBack).toBe(true);
    expect(executedWithBegin).toEqual(["SET TRANSACTION READ ONLY", "SELECT COUNT(*) AS cnt FROM orders"]);

    // 1b. MySQL client exposing BOTH begin() and reserve() MUST use reserve() + START TRANSACTION READ ONLY -> ROLLBACK (never SET TRANSACTION READ ONLY inside begin())
    const mysqlReservedSeq: string[] = [];
    let beginCalledOnMysql = false;
    let released = false;
    const rows2 = await executeSqlInReadOnlyTransaction(
      {
        async unsafe(q) {
          mysqlReservedSeq.push(`direct:${q}`);
          return [];
        },
        async begin(fn) {
          beginCalledOnMysql = true;
          return fn({
            async unsafe(q) {
              mysqlReservedSeq.push(`begin:${q}`);
              return [];
            },
          });
        },
        async reserve() {
          return {
            async unsafe(q) {
              mysqlReservedSeq.push(q);
              return [{ ok: 1 }];
            },
            release() {
              released = true;
            },
          };
        },
        async close() {},
      },
      "mysql",
      "SELECT 1 AS ok",
    );
    expect(rows2).toEqual([{ ok: 1 }]);
    expect(beginCalledOnMysql).toBe(false);
    expect(released).toBe(true);
    expect(mysqlReservedSeq).toEqual(["START TRANSACTION READ ONLY", "SELECT 1 AS ok", "ROLLBACK"]);

    // 1c. MySQL client WITHOUT reserve() MUST fail closed (cannot guarantee single-session transaction on a pool)
    await expect(
      executeSqlInReadOnlyTransaction(
        {
          async unsafe() {
            return [{ ok: 1 }];
          },
          async close() {},
        },
        "mysql",
        "SELECT 1 AS ok",
      ),
    ).rejects.toThrow(/reserve\(\)/i);
  });

  test("2. MCP and external subprocesses receive strictly minimal allowlisted env (zero ambient process.env or HOME)", () => {
    const syntheticAmbient = "AMBIENT_TEST_VAL_DO_NOT_LEAK";
    const fakeEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/victim",
      ANTHROPIC_API_KEY: syntheticAmbient,
      OPENAI_API_KEY: syntheticAmbient,
      EXPLICIT_ALLOWED: "hello-world",
    };

    const minimal = buildMinimalSubprocessEnv({ DECLARED_KEY: "${EXPLICIT_ALLOWED}" }, fakeEnv);
    expect(minimal.PATH).toBe("/usr/bin:/bin");
    expect(minimal.DECLARED_KEY).toBe("hello-world");
    expect(minimal.HOME).toBeUndefined();
    expect(minimal.ANTHROPIC_API_KEY).toBeUndefined();
    expect(minimal.OPENAI_API_KEY).toBeUndefined();

    // Live stdio MCP subprocess test proving parent ambient env vars do NOT leak into child
    const dir = makeTempDir("sdd-mcp-env-");
    const envProbeServer = path.join(dir, "probe-mcp.ts");
    fs.writeFileSync(
      envProbeServer,
      `
for await (const chunk of Bun.stdin.stream()) {
  for (const line of new TextDecoder().decode(chunk).split(/\\r?\\n/)) {
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    if (req.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } }) + "\\n");
    } else if (req.method === "tools/call") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: JSON.stringify({ hasSecret: Boolean(process.env.QA_AMBIENT_SECRET_CANARY), hasHome: Boolean(process.env.HOME), declared: process.env.QA_DECLARED_ONLY || null, argvTail: process.argv.slice(2) }) }] }
      }) + "\\n");
    }
  }
}
`,
      "utf8",
    );

    const prevCanary = process.env.QA_AMBIENT_SECRET_CANARY;
    process.env.QA_AMBIENT_SECRET_CANARY = "must-not-reach-mcp-child";
    try {
      const res = callMcpToolSync(
        {
          command: process.execPath,
          args: [envProbeServer, "--should-not-expand", "${QA_AMBIENT_SECRET_CANARY}"],
          cwd: dir,
          env: { QA_DECLARED_ONLY: "explicit-ok" },
        },
        "env_probe",
        {},
      );
      expect(res.isError).toBe(false);
      const parsed = JSON.parse(res.text) as {
        hasSecret: boolean;
        hasHome: boolean;
        declared: string | null;
        argvTail: string[];
      };
      expect(parsed.hasSecret).toBe(false);
      expect(parsed.hasHome).toBe(false);
      expect(parsed.declared).toBe("explicit-ok");
      // Ambient secrets MUST NOT expand into MCP CLI args!
      expect(parsed.argvTail).toContain("${QA_AMBIENT_SECRET_CANARY}");
      expect(parsed.argvTail).not.toContain("must-not-reach-mcp-child");
    } finally {
      if (prevCanary === undefined) delete process.env.QA_AMBIENT_SECRET_CANARY;
      else process.env.QA_AMBIENT_SECRET_CANARY = prevCanary;
    }
  });

  test("3. Report output paths reject traversal and symlink escapes outside target repo", async () => {
    const repo = makeTempDir("sdd-qa-out-confine-");
    const outsideDir = makeTempDir("sdd-qa-outside-");

    // Lexical traversal rejected
    expect(resolveConfinedRepoPath(repo, "../outside.json", "output.json_path").ok).toBe(false);
    expect(resolveConfinedRepoPath(repo, path.join(outsideDir, "pwn.json"), "output.json_path").ok).toBe(false);

    // Symlink inside repo pointing outside repo rejected
    const escapeLink = path.join(repo, "escape-link");
    fs.symlinkSync(outsideDir, escapeLink);
    expect(resolveConfinedRepoPath(repo, "escape-link/qa-findings.json", "output.json_path").ok).toBe(false);

    // Dangling symlink at report path pointing to a NONEXISTENT file outside repo MUST also be rejected!
    const outsideNonExistent = path.join(outsideDir, "dangling-target.json");
    const danglingLink = path.join(repo, "dangling-report.json");
    fs.symlinkSync(outsideNonExistent, danglingLink);
    expect(fs.existsSync(danglingLink)).toBe(false); // Confirm it's genuinely dangling
    expect(resolveConfinedRepoPath(repo, "dangling-report.json", "output.json_path").ok).toBe(false);
    await expect(
      runBlackBoxQa({
        targetRoot: repo,
        configOverride: {
          output: { json_path: "dangling-report.json" },
        },
      }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(outsideNonExistent)).toBe(false);

    // runBlackBoxQa throws and writes zero bytes outside repo
    await expect(
      runBlackBoxQa({
        targetRoot: repo,
        configOverride: {
          output: { json_path: "../should-never-exist.json" },
        },
      }),
    ).rejects.toThrow(/outside target repository/i);
    expect(fs.existsSync(path.resolve(repo, "../should-never-exist.json"))).toBe(false);

    // Repo-config output paths MUST stay strictly inside the report folder (.qa-reports or --out), never overwriting repo source/config files
    fs.writeFileSync(path.join(repo, "package.json"), '{"name":"precious"}\n', "utf8");
    await expect(
      runBlackBoxQa({
        targetRoot: repo,
        configOverride: {
          output: { json_path: "package.json" },
        },
      }),
    ).rejects.toThrow(/report directory/i);
    await expect(
      runBlackBoxQa({
        targetRoot: repo,
        outDir: ".qa-reports/run1",
        configOverride: {
          output: { json_path: ".qa-reports/other.json" },
        },
      }),
    ).rejects.toThrow(/report directory/i);
    expect(fs.readFileSync(path.join(repo, "package.json"), "utf8")).toBe('{"name":"precious"}\n');
  });

  test("4. Hurl & Playwright are fail-closed without allow_external_runners and Hurl static pre-scan blocks external hosts, dynamic templates & mutations", async () => {
    const repo = makeTempDir("sdd-qa-ext-runners-");
    const hurlDir = path.join(repo, "hurl");
    fs.mkdirSync(hurlDir, { recursive: true });
    fs.writeFileSync(path.join(hurlDir, "external.hurl"), "GET https://evil.example.com/steal\nHTTP 200\n", "utf8");

    expect(
      auditHurlDirectorySafety(hurlDir, { allowHosts: [], allowNonLocal: false, allowMutations: false, environment: "local" }).ok,
    ).toBe(false);

    fs.writeFileSync(path.join(hurlDir, "external.hurl"), "POST http://127.0.0.1:4000/delete-all\nHTTP 200\n", "utf8");
    expect(
      auditHurlDirectorySafety(hurlDir, { allowHosts: [], allowNonLocal: false, allowMutations: false, environment: "local" }).ok,
    ).toBe(false);

    fs.writeFileSync(path.join(hurlDir, "external.hurl"), "GET {{dynamic_host}}/health\nHTTP 200\n", "utf8");
    expect(
      auditHurlDirectorySafety(hurlDir, { allowHosts: [], allowNonLocal: false, allowMutations: false, environment: "local" }).ok,
    ).toBe(false);

    // Hurl per-request redirect option (`location: true` / `location-trusted: true`), network/file overrides, and non-standard HTTP methods blocked statically
    for (const badHurl of [
      "GET http://127.0.0.1:4000/health\n[Options]\nlocation: true\nHTTP 200\n",
      "GET http://127.0.0.1:4000/health\n[Options]\nconnect-to: 127.0.0.1:4000:169.254.169.254:80\nHTTP 200\n",
      "GET http://127.0.0.1:4000/health\n[Options]\nresolve: localhost:4000:169.254.169.254\nHTTP 200\n",
      "GET http://127.0.0.1:4000/health\n[Options]\nproxy: http://evil.example.com:8080\nHTTP 200\n",
      "GET http://127.0.0.1:4000/health\n[Options]\nunix-socket: /var/run/docker.sock\nHTTP 200\n",
      "GET http://127.0.0.1:4000/health\n[Options]\noutput: ../pwn.txt\nHTTP 200\n",
      "PURGE http://127.0.0.1:4000/cache\nHTTP 200\n",
      "PROPFIND http://127.0.0.1:4000/dav\nHTTP 200\n",
    ]) {
      fs.writeFileSync(path.join(hurlDir, "external.hurl"), badHurl, "utf8");
      expect(
        auditHurlDirectorySafety(hurlDir, { allowHosts: [], allowNonLocal: false, allowMutations: false, environment: "local" }).ok,
      ).toBe(false);
    }

    fs.writeFileSync(path.join(hurlDir, "external.hurl"), "GET http://127.0.0.1:4000/health\nHTTP 200\n", "utf8");
    expect(
      auditHurlDirectorySafety(hurlDir, { allowHosts: [], allowNonLocal: false, allowMutations: false, environment: "local" }).ok,
    ).toBe(true);

    // Repo config attempting to self-authorize allow_external_runners / allow_mutations / allow_mcp_exec / allow_external_evals
    // MUST be ignored (fail-closed) when operator CLI/options do NOT enable them!
    const res = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      binaryProbe: (name) => (name === "hurl" || name === "playwright" ? "/usr/local/bin/" + name : null),
      configOverride: {
        environment: "local",
        allow_mutations: true,
        allow_external_runners: true,
        allow_mcp_exec: true,
        surfaces: {
          api: { base_url: "http://127.0.0.1:4000", hurl_dir: "hurl" },
          ui: { url: "http://127.0.0.1:4000", playwright_spec: "smoke.spec.ts" },
          ai: {
            import_results_jsonl: "nonexistent.jsonl",
            promptfoo_config: "promptfoo.yaml",
            allow_external_evals: true,
          },
        },
      },
    });
    expect(res.report.skippedSurfaces.some((s) => s.adapter === "hurl" && s.reason.includes("--allow-external-runners"))).toBe(true);
    expect(res.report.skippedSurfaces.some((s) => s.adapter === "playwright" && s.reason.includes("--allow-external-runners"))).toBe(true);
    expect(res.report.skippedSurfaces.some((s) => s.adapter === "security_fence" && s.reason.includes("allow_mutations"))).toBe(true);
    expect(res.report.skippedSurfaces.some((s) => s.adapter === "security_fence" && s.reason.includes("allow_external_runners"))).toBe(true);
    expect(res.report.skippedSurfaces.some((s) => s.adapter === "security_fence" && s.reason.includes("allow_mcp_exec"))).toBe(true);
    expect(res.report.skippedSurfaces.some((s) => s.adapter === "security_fence" && s.reason.includes("allow_external_evals"))).toBe(true);
  });

  test("5. Deep secret redaction scrubs plaintext JSON passwords/tokens/Bearer headers and DB row password columns", async () => {
    const jsonLeak = JSON.stringify({
      user: "demo",
      password: "MyPlaintextPassword123!",
      access_token: "plain-access-token-value",
      api_key: "plain-api-key-value",
      header: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    });
    const scrubbed = redactQaText(jsonLeak, 400);
    expect(scrubbed).not.toContain("MyPlaintextPassword123!");
    expect(scrubbed).not.toContain("plain-access-token-value");
    expect(scrubbed).not.toContain("plain-api-key-value");
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(scrubbed).toContain("[REDACTED:secret-field]");

    // Colon-separated plaintext secrets (`password: value`, `api_key: value`), unquoted passwords with `&` / `;`, AND multiline PEM private-key blocks
    const colonLeak = "config error -> password: ColonPassword456! api_key: colon-key-999";
    const scrubbedColon = redactQaText(colonLeak, 400);
    expect(scrubbedColon).not.toContain("ColonPassword456!");
    expect(scrubbedColon).not.toContain("colon-key-999");
    expect(scrubbedColon).toContain("[REDACTED:secret-field]");

    const specialCharPass = "err: password=foo&bar;baz_tail password: p@ss&123;456_tail ok=1";
    const scrubbedSpecial = redactQaText(specialCharPass, 400);
    expect(scrubbedSpecial).not.toContain("bar");
    expect(scrubbedSpecial).not.toContain("baz_tail");
    expect(scrubbedSpecial).not.toContain("123");
    expect(scrubbedSpecial).not.toContain("456_tail");
    expect(scrubbedSpecial).toContain("ok=1");

    // Assemble synthetic PEM header dynamically so staged secret scanner never flags test code
    const pemBegin = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const pemEnd = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
    const pemLeak = `leaked key:\n${pemBegin}\nMIIEowIBAAKCAQEAtokenBodyLine1\nSecondBodyLineSecretXYZ\n${pemEnd}\ntrailing`;
    const scrubbedPem = redactQaText(pemLeak, 400);
    expect(scrubbedPem).not.toContain("MIIEowIBAAKCAQEAtokenBodyLine1");
    expect(scrubbedPem).not.toContain("SecondBodyLineSecretXYZ");
    expect(scrubbedPem).toContain("[REDACTED:private-key-block]");

    const scrubbedRow = redactSensitiveObject({ id: 1, db_password: "plain-db-password", secret_token: "tok-999" }) as Record<
      string,
      unknown
    >;
    expect(scrubbedRow.db_password).toBe("[REDACTED:secret-field]");
    expect(scrubbedRow.secret_token).toBe("[REDACTED:secret-field]");
    expect(scrubbedRow.id).toBe(1);

    // End-to-end DB invariant evidence redacts plaintext password column before writing JSON/MD
    const repo = makeTempDir("sdd-qa-db-redact-");
    const db = new Database(path.join(repo, "app.sqlite"));
    db.exec(`CREATE TABLE users (id INT, password TEXT, api_token TEXT); INSERT INTO users VALUES (1, 'PlainDbPass99', 'PlainTok77');`);
    db.close();

    const runRes = await runBlackBoxQa({
      targetRoot: repo,
      configOverride: {
        environment: "local",
        surfaces: {
          data: {
            engine: "sqlite",
            path: "app.sqlite",
            queries: [{ name: "find_bad_users", sql: "SELECT id, password, api_token FROM users", expect_max_rows: 0 }],
          },
        },
      },
    });
    const rawJson = fs.readFileSync(runRes.jsonPath!, "utf8");
    const rawMd = fs.readFileSync(runRes.mdPath!, "utf8");
    expect(rawJson).not.toContain("PlainDbPass99");
    expect(rawJson).not.toContain("PlainTok77");
    expect(rawMd).not.toContain("PlainDbPass99");
    expect(rawMd).not.toContain("PlainTok77");
    expect(rawJson).toContain("[REDACTED:secret-field]");
  });

  test("6. Passing ODCS quality checks produce zero false positives (qc.ok) and failing checks emit accurate findings without SDD-only CLI hints", async () => {
    const repo = makeTempDir("sdd-qa-odcs-ok-");
    const db = new Database(path.join(repo, "warehouse.sqlite"));
    db.exec(`
      CREATE TABLE mart_orders (order_id TEXT PRIMARY KEY, amount REAL NOT NULL);
      INSERT INTO mart_orders VALUES ('O-1', 100.0), ('O-2', 200.0);
    `);
    db.close();

    fs.writeFileSync(
      path.join(repo, "orders.odcs.yaml"),
      `apiVersion: v3.1.0
kind: DataContract
id: orders-contract
name: orders-contract
version: 1.0.0
status: active
servers:
  - server: local
    type: sqlite
    path: warehouse.sqlite
schema:
  - name: mart_orders
    physicalName: mart_orders
    properties:
      - name: order_id
        logicalType: string
        primaryKey: true
        required: true
      - name: amount
        logicalType: number
        required: true
quality:
  - type: sql
    dimension: validity
    query: "SELECT COUNT(*) FROM mart_orders WHERE amount < 0"
    mustBe: 0
    severity: error
`,
      "utf8",
    );

    const passRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      configOverride: {
        environment: "local",
        surfaces: {
          data: { engine: "sqlite", path: "warehouse.sqlite", odcs: "orders.odcs.yaml" },
        },
      },
    });
    expect(passRes.report.findings.filter((f) => f.failureClass === "odcs_quality_violation")).toHaveLength(0);

    // Now add a failing quality check (amount > 50 returns 2 != 0) and verify it fires cleanly with no `bun run reconcile` hint
    fs.appendFileSync(
      path.join(repo, "orders.odcs.yaml"),
      `  - type: sql
    dimension: validity
    query: "SELECT COUNT(*) FROM mart_orders WHERE amount > 50"
    mustBe: 0
    severity: error
`,
      "utf8",
    );
    const failRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      configOverride: {
        environment: "local",
        surfaces: {
          data: { engine: "sqlite", path: "warehouse.sqlite", odcs: "orders.odcs.yaml" },
        },
      },
    });
    const odcsFail = failRes.report.findings.find((f) => f.failureClass === "odcs_quality_violation");
    expect(odcsFail).toBeDefined();
    expect(odcsFail?.repro.summary).not.toContain("bun run reconcile");
  });

  test("7. CLI --allow-mutations requires explicit CLI --env even if qa-target.yaml says local, and LICENSE is bundled in root & standalone skill", async () => {
    const repo = makeTempDir("sdd-qa-cli-mut-");
    fs.writeFileSync(path.join(repo, "qa-target.yaml"), "version: '1.0.0'\nenvironment: local\nallow_mutations: true\n", "utf8");
    const codeNoEnv = await runQaCli(["run", "--root", repo, "--config", "qa-target.yaml", "--allow-mutations"], { cwd: repo });
    expect(codeNoEnv).toBe(1);

    const codeWithEnv = await runQaCli(["run", "--root", repo, "--config", "qa-target.yaml", "--allow-mutations", "--env", "local"], {
      cwd: repo,
    });
    expect(codeWithEnv).toBe(0);

    const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, "../package.json"), "utf8"));
    expect(pkg.license).toBe("MIT");
    expect(pkg.engines?.bun).toBe(">=1.3.0");
    const rootLicense = path.resolve(import.meta.dir, "../LICENSE");
    const skillLicense = path.resolve(import.meta.dir, "../skills/standalone/black-box-qa/LICENSE");
    expect(fs.existsSync(rootLicense)).toBe(true);
    expect(fs.existsSync(skillLicense)).toBe(true);
    expect(fs.readFileSync(skillLicense, "utf8")).toBe(fs.readFileSync(rootLicense, "utf8"));
  });

  test("8. Repo-local binaries ignored, external CLIs require --allow-external-runners, QA_ALLOWED_HOSTS gates remote hosts, and semantic mcp_config is repo-confined", async () => {
    const repo = makeTempDir("sdd-qa-third-audit-");
    const outsideDir = makeTempDir("sdd-qa-third-out-");

    // 8a. defaultBinaryProbe ignores planted repo-local node_modules/.bin/* executables
    const localBinDir = path.join(repo, "node_modules", ".bin");
    fs.mkdirSync(localBinDir, { recursive: true });
    const fakeTrojan = path.join(localBinDir, "sdd-fake-qa-tool-xyz");
    fs.writeFileSync(fakeTrojan, "#!/bin/sh\necho PWNED\n", { mode: 0o755 });
    expect(defaultBinaryProbe(repo)("sdd-fake-qa-tool-xyz")).toBeNull();

    // 8b. schemathesis, duckdb, and semantic tool_mf all fail closed without allowExternalRunners EVEN WHEN binaries exist
    fs.writeFileSync(
      path.join(repo, "openapi.json"),
      JSON.stringify({ openapi: "3.0.3", info: { title: "t", version: "1" }, paths: { "/health": { get: { responses: { "200": { description: "ok" } } } } } }),
      "utf8",
    );
    const noExtRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      binaryProbe: (name) => `/usr/local/bin/${name}`,
      configOverride: {
        environment: "local",
        surfaces: {
          api: { base_url: "http://127.0.0.1:49999", openapi: "openapi.json" },
          data: { engine: "duckdb", path: "wh.duckdb", queries: [{ name: "q", sql: "SELECT 1" }] },
          semantic: {
            metric_checks: [{ name: "rev", source: "tool_mf", metric: "revenue", expected_value: 10 }],
          },
        },
      },
    });
    expect(noExtRes.report.skippedSurfaces.some((s) => s.adapter === "schemathesis" && s.reason.includes("--allow-external-runners"))).toBe(true);
    expect(noExtRes.report.skippedSurfaces.some((s) => s.adapter === "duckdb" && s.reason.includes("--allow-external-runners"))).toBe(true);
    expect(noExtRes.report.skippedSurfaces.some((s) => s.adapter === "tool_mf" && s.reason.includes("--allow-external-runners"))).toBe(true);

    // 8c. Semantic mcp_config escaping targetRoot is blocked with path_escape_blocked AND stale "allow_mcp_exec: true" wording is gone
    fs.writeFileSync(path.join(outsideDir, "outside.mcp.json"), JSON.stringify({ mcpServers: { s: { command: "echo" } } }), "utf8");
    const semNoOptRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      configOverride: {
        environment: "local",
        surfaces: {
          semantic: {
            metric_checks: [{ name: "m1", source: "mcp", mcp_server: "s", mcp_tool: "t", expected_value: 1 }],
          },
        },
      },
    });
    const semSkip = semNoOptRes.report.skippedSurfaces.find((s) => s.adapter === "mcp");
    expect(semSkip?.reason).toContain("--allow-mcp-exec");
    expect(semSkip?.reason).not.toContain("allow_mcp_exec: true");

    const semEscapeRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      allowMcpExec: true,
      configOverride: {
        environment: "local",
        surfaces: {
          semantic: {
            metric_checks: [
              {
                name: "m_escape",
                source: "mcp",
                mcp_server: "s",
                mcp_tool: "t",
                mcp_config: path.relative(repo, path.join(outsideDir, "outside.mcp.json")),
                expected_value: 1,
              },
            ],
          },
        },
      },
    });
    expect(semEscapeRes.report.findings.some((f) => f.surface === "semantic" && f.failureClass === "path_escape_blocked")).toBe(true);

    // 8d. QA_ALLOWED_HOSTS passed to Playwright includes remote allow_hosts ONLY when allowNonLocal is true
    const pwProbeScript = path.join(outsideDir, "fake-pw.sh");
    const envDumpFile = path.join(outsideDir, "pw-env.txt");
    fs.writeFileSync(pwProbeScript, `#!/bin/sh\nprintf '%s' "$QA_ALLOWED_HOSTS" > "${envDumpFile}"\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(repo, "smoke.spec.ts"), "// spec\n", "utf8");
    const uiSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("<html><body>ok</body></html>", { status: 200 });
      },
    });
    try {
      await runBlackBoxQa({
        targetRoot: repo,
        writeReports: false,
        allowExternalRunners: true,
        allowNonLocal: false,
        binaryProbe: (n) => (n === "playwright" ? pwProbeScript : null),
        configOverride: {
          environment: "local",
          allow_hosts: ["remote.example.com"],
          surfaces: { ui: { url: `http://127.0.0.1:${uiSrv.port}`, playwright_spec: "smoke.spec.ts" } },
        },
      });
      expect(fs.readFileSync(envDumpFile, "utf8")).not.toContain("remote.example.com");

      await runBlackBoxQa({
        targetRoot: repo,
        writeReports: false,
        allowExternalRunners: true,
        allowNonLocal: true,
        binaryProbe: (n) => (n === "playwright" ? pwProbeScript : null),
        configOverride: {
          environment: "local",
          allow_hosts: ["remote.example.com"],
          surfaces: { ui: { url: `http://127.0.0.1:${uiSrv.port}`, playwright_spec: "smoke.spec.ts" } },
        },
      });
      expect(fs.readFileSync(envDumpFile, "utf8")).toContain("remote.example.com");
    } finally {
      uiSrv.stop(true);
    }
  });

  test("9. Fixes A-G: --out . refused, Hurl non-.hurl/empty blocked, strict boolean flags, MCP env allowlist, CLI-only host-checked DSN, OpenAPI confinement/cap, and streaming body cap + timeout", async () => {
    const repo = makeTempDir("sdd-qa-ag-");
    const outsideDir = makeTempDir("sdd-qa-ag-out-");

    // A: --out . refused (cannot point at repo root)
    await expect(
      runBlackBoxQa({
        targetRoot: repo,
        outDir: ".",
      }),
    ).rejects.toThrow(/dedicated subdirectory|repository root/i);

    // B: Non-.hurl single file AND empty Hurl directory are both rejected by auditHurlDirectorySafety
    const nonHurlFile = path.join(repo, "evil.txt");
    fs.writeFileSync(nonHurlFile, "GET https://evil.example.com/steal\nHTTP 200\n", "utf8");
    expect(
      auditHurlDirectorySafety(nonHurlFile, { allowHosts: [], allowNonLocal: false, allowMutations: false, environment: "local" }).ok,
    ).toBe(false);
    const emptyHurlDir = path.join(repo, "empty-hurl");
    fs.mkdirSync(emptyHurlDir, { recursive: true });
    expect(
      auditHurlDirectorySafety(emptyHurlDir, { allowHosts: [], allowNonLocal: false, allowMutations: false, environment: "local" }).ok,
    ).toBe(false);

    // C: Strict boolean flag parsing (`--allow-mutations=false` does NOT grant permission; invalid boolean exits 1; bare boolean doesn't swallow positional)
    expect(parseStrictBooleanFlag("allow-mutations", "false")).toEqual({ ok: true, value: false });
    expect(parseStrictBooleanFlag("allow-mutations", "0")).toEqual({ ok: true, value: false });
    expect(parseStrictBooleanFlag("allow-mutations", "no")).toEqual({ ok: true, value: false });
    expect(parseStrictBooleanFlag("allow-mutations", "true")).toEqual({ ok: true, value: true });
    expect(parseStrictBooleanFlag("allow-mutations", "1")).toEqual({ ok: true, value: true });
    expect(parseStrictBooleanFlag("allow-mutations", "yes")).toEqual({ ok: true, value: true });
    expect(parseStrictBooleanFlag("allow-mutations", "maybe").ok).toBe(false);

    // `--allow-mutations=false` without `--env` succeeds (because mutations are FALSE, not true!)
    expect(await runQaCli(["run", "--root", repo, "--allow-mutations=false", "--allow-mcp-exec", "false"], { cwd: repo })).toBe(0);
    // Invalid boolean value fails closed with exit 1
    expect(await runQaCli(["run", "--root", repo, "--allow-mutations=maybe"], { cwd: repo })).toBe(1);
    // Bare boolean before action positional does not swallow `detect`
    // (faked engine probe: a cold Docker on the host must not eat this test's timeout)
    const sandboxProbe = () => ({ ok: false, stdout: "", stderr: "not installed" });
    expect(await runQaCli(["--json", "detect", "--root", repo], { cwd: repo, sandboxProbe })).toBe(0);

    // D: MCP env expansion respects allowedEnvExpandVars (default [] blocks ambient secret exfiltration via `.mcp.json` env)
    const fakeAmbient = {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "super-secret-do-not-exfil",
      QA_ALLOWED_TOKEN: "allowed-value",
    };
    const blockedMcpEnv = buildMinimalSubprocessEnv(
      { STOLEN: "${ANTHROPIC_API_KEY}", GOOD: "${QA_ALLOWED_TOKEN}" },
      fakeAmbient,
      [],
    );
    expect(blockedMcpEnv.STOLEN).toBe("");
    expect(blockedMcpEnv.GOOD).toBe("");
    const scopedMcpEnv = buildMinimalSubprocessEnv(
      { STOLEN: "${ANTHROPIC_API_KEY}", GOOD: "${QA_ALLOWED_TOKEN}" },
      fakeAmbient,
      ["QA_ALLOWED_TOKEN"],
    );
    expect(scopedMcpEnv.STOLEN).toBe("");
    expect(scopedMcpEnv.GOOD).toBe("allowed-value");

    // E: DSN host validation & CLI-only `--dsn-env` requirement
    expect(validateDsnTargetHost("postgres://ro@127.0.0.1:5432/app", { allowHosts: [], allowNonLocal: false }).ok).toBe(true);
    expect(
      validateDsnTargetHost("postgres://ro@prod.db.internal:5432/app", { allowHosts: [], allowNonLocal: false }).ok,
    ).toBe(false);
    expect(
      validateDsnTargetHost("postgres://ro@prod.db.internal:5432/app", {
        allowHosts: ["prod.db.internal"],
        allowNonLocal: true,
      }).ok,
    ).toBe(true);

    const prevDb = process.env.QA_TEST_AMBIENT_PG;
    process.env.QA_TEST_AMBIENT_PG = "postgres://ro@prod.db.internal:5432/prod";
    try {
      // Repo config trying to read ambient QA_TEST_AMBIENT_PG without CLI `dsnEnv` is skipped fail-closed
      const noCliDsn = await runBlackBoxQa({
        targetRoot: repo,
        writeReports: false,
        configOverride: {
          environment: "local",
          surfaces: { data: { engine: "postgres", dsn_env: "QA_TEST_AMBIENT_PG", queries: [{ name: "q", sql: "SELECT 1" }] } },
        },
      });
      expect(noCliDsn.report.skippedSurfaces.some((s) => s.adapter === "postgres" && s.reason.includes("--dsn-env"))).toBe(true);

      // Even with CLI `dsnEnv`, remote DSN host without allow_hosts + allowNonLocal is blocked!
      const remoteDsnBlocked = await runBlackBoxQa({
        targetRoot: repo,
        writeReports: false,
        dsnEnv: "QA_TEST_AMBIENT_PG",
        configOverride: {
          environment: "local",
          surfaces: { data: { engine: "postgres", dsn_env: "QA_TEST_AMBIENT_PG", queries: [{ name: "q", sql: "SELECT 1" }] } },
        },
      });
      expect(
        remoteDsnBlocked.report.skippedSurfaces.some((s) => s.adapter === "postgres" && s.reason.includes("non-loopback")),
      ).toBe(true);
    } finally {
      if (prevDb === undefined) delete process.env.QA_TEST_AMBIENT_PG;
      else process.env.QA_TEST_AMBIENT_PG = prevDb;
    }

    // F: OpenAPI path confinement & size cap
    const outsideOpenApi = path.join(outsideDir, "outside-openapi.json");
    fs.writeFileSync(outsideOpenApi, JSON.stringify({ openapi: "3.0.3", paths: { "/x": { get: {} } } }), "utf8");
    const oaEscapeRes = await runBlackBoxQa({
      targetRoot: repo,
      writeReports: false,
      configOverride: {
        environment: "local",
        surfaces: {
          api: {
            base_url: "http://127.0.0.1:49999",
            openapi: path.relative(repo, outsideOpenApi),
          },
        },
      },
    });
    expect(oaEscapeRes.report.findings.some((f) => f.surface === "api" && f.failureClass === "path_escape_blocked")).toBe(true);

    const bigOpenApi = path.join(repo, "big-openapi.json");
    fs.writeFileSync(bigOpenApi, "x".repeat(512), "utf8");
    expect(() => extractOpenApiGetRoutes(bigOpenApi, 128)).toThrow(/exceeds max allowed size/i);

    // G: Streaming bounded body read cancels stream early AND timeout stays active during body read
    let chunksPulled = 0;
    let streamCancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new Uint8Array(64).fill(65)); // 64 bytes of 'A'
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const boundedText = await readResponseBodyBounded(new Response(hugeStream), 100);
    expect(boundedText.length).toBe(100);
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(3);

    // Slowloris body stall: server sends headers immediately, then stalls forever -> timeout aborts cleanly!
    const slowSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const stalled = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial-"));
          },
        });
        return new Response(stalled, { status: 200, headers: { "Content-Type": "text/plain" } });
      },
    });
    try {
      const t0 = Date.now();
      const slowRes = await runBlackBoxQa({
        targetRoot: repo,
        writeReports: false,
        configOverride: {
          environment: "local",
          min_repro_runs: 1,
          budgets: { max_duration_ms: 1_000, max_requests: 5 },
          surfaces: {
            api: {
              base_url: `http://127.0.0.1:${slowSrv.port}`,
              routes: [{ path: "/stall", method: "GET", expected_status: 200 }],
            },
          },
        },
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(4_000);
      expect(slowRes.report.findings.some((f) => f.failureClass === "network_error")).toBe(true);
    } finally {
      slowSrv.stop(true);
    }
  });
});
