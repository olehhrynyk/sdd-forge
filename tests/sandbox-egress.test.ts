import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ClaudeCliDriver } from "../src/factory/drivers/index.ts";
import { runFactoryDoctor } from "../src/factory/harness-check.ts";
import { loadProject } from "../src/loader.ts";
import { prepareSandboxCredentials } from "../src/sandbox/credentials.ts";
import { startEgressProxy } from "../src/sandbox/egress-proxy.ts";
import { classifyBlockedEgressIp, resolveAndValidateEgressTarget } from "../src/sandbox/net-policy.ts";
import {
  forceRemoveSandboxContainer,
  prepareContainerSandboxInvocation,
  probeSandboxCapabilities,
  SANDBOX_DETECT_BUDGET_MS,
  SandboxUnavailableError,
} from "../src/sandbox/runner.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sendRawProxyRequest(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port }, () => {
      sock.write(rawRequest);
    });
    let acc = "";
    sock.on("data", (chunk) => {
      acc += chunk.toString("utf8");
      if (acc.includes("\r\n\r\n") && (acc.startsWith("HTTP/1.1 403") || acc.startsWith("HTTP/1.1 400") || acc.includes("ok-from-target"))) {
        sock.destroy();
        resolve(acc);
      }
    });
    sock.on("end", () => resolve(acc));
    sock.on("error", reject);
    sock.setTimeout(3_000, () => {
      sock.destroy();
      resolve(acc);
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Phase 3: Opt-In Container + Egress-Filtered Sandbox Wrapper", () => {
  test("1. Network policy blocks cloud metadata, RFC1918, CGNAT, DNS rebinding, and unauthorized loopback ports", async () => {
    // Cloud metadata & private ranges blocked
    expect(classifyBlockedEgressIp("169.254.169.254")).toContain("metadata");
    expect(classifyBlockedEgressIp("::ffff:169.254.169.254")).toContain("metadata");
    expect(classifyBlockedEgressIp("fd00:ec2::254")).toContain("metadata");
    expect(classifyBlockedEgressIp("10.0.0.5")).toContain("RFC1918");
    expect(classifyBlockedEgressIp("172.16.4.1")).toContain("RFC1918");
    expect(classifyBlockedEgressIp("192.168.1.10")).toContain("RFC1918");
    expect(classifyBlockedEgressIp("100.64.0.1")).toContain("CGNAT");
    expect(classifyBlockedEgressIp("fe80::1")).toContain("link-local");
    expect(classifyBlockedEgressIp("fc00::1")).toContain("unique-local");
    expect(classifyBlockedEgressIp("127.0.0.1")).toContain("loopback");

    // DNS rebinding defense: if ANY resolved record is private/metadata, entire target is DENIED
    const rebindRes = await resolveAndValidateEgressTarget("api.anthropic.com", 443, {
      allowDomains: ["api.anthropic.com"],
      lookupAll: async () => [
        { address: "160.79.104.10", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    expect(rebindRes.ok).toBe(false);

    // Clean allowlisted domain resolves once and returns exact dialIp
    const cleanRes = await resolveAndValidateEgressTarget("api.anthropic.com", 443, {
      allowDomains: ["api.anthropic.com"],
      lookupAll: async () => [{ address: "160.79.104.10", family: 4 }],
    });
    expect(cleanRes).toEqual({
      ok: true,
      hostname: "api.anthropic.com",
      dialIp: "160.79.104.10",
      port: 443,
      isLoopbackQa: false,
    });

    // Loopback QA port allowlist permits ONLY declared port
    const qaAllowed = await resolveAndValidateEgressTarget("host.docker.internal", 3000, {
      allowDomains: [],
      allowLoopbackPorts: [3000],
    });
    expect(qaAllowed.ok).toBe(true);
    const qaDenied = await resolveAndValidateEgressTarget("host.docker.internal", 5432, {
      allowDomains: [],
      allowLoopbackPorts: [3000],
    });
    expect(qaDenied.ok).toBe(false);
  });

  test("2. Zero-dep live egress proxy blocks metadata/RFC1918/unlisted domains, forwards allowlisted QA port, and writes audit JSONL", async () => {
    const tmp = makeTempDir("sdd-egress-");
    const auditLogPath = path.join(tmp, ".sdd/audit/egress.jsonl");

    const targetServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response("ok-from-target", { status: 200 });
      },
    });

    const proxy = await startEgressProxy({
      policy: {
        allowDomains: ["api.anthropic.com"],
        allowLoopbackPorts: [targetServer.port!],
      },
      auditLogPath,
    });

    try {
      // Blocked: AWS metadata IPv4
      const metaResp = await sendRawProxyRequest(
        proxy.port,
        "CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n",
      );
      expect(metaResp).toContain("403 Forbidden");

      // Blocked: RFC1918 private IP
      const privResp = await sendRawProxyRequest(
        proxy.port,
        "CONNECT 10.0.0.1:443 HTTP/1.1\r\nHost: 10.0.0.1:443\r\n\r\n",
      );
      expect(privResp).toContain("403 Forbidden");

      // Blocked: Unlisted domain
      const evilResp = await sendRawProxyRequest(
        proxy.port,
        "CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n",
      );
      expect(evilResp).toContain("403 Forbidden");

      // Blocked: Unauthorized loopback port (e.g., Postgres 5432)
      const pgResp = await sendRawProxyRequest(
        proxy.port,
        "GET http://127.0.0.1:5432/ HTTP/1.1\r\nHost: 127.0.0.1:5432\r\n\r\n",
      );
      expect(pgResp).toContain("403 Forbidden");

      // Allowed: Explicit QA loopback target port
      const okResp = await sendRawProxyRequest(
        proxy.port,
        `GET http://127.0.0.1:${targetServer.port}/health HTTP/1.1\r\nHost: 127.0.0.1:${targetServer.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(okResp).toContain("200 OK");
      expect(okResp).toContain("ok-from-target");

      expect(proxy.stats.denied).toBe(4);
      expect(proxy.stats.allowed).toBe(1);

      const logLines = fs.readFileSync(auditLogPath, "utf8").trim().split("\n");
      expect(logLines.length).toBe(5);
      expect(logLines.filter((l) => l.includes('"decision":"DENY"')).length).toBe(4);
      expect(logLines.filter((l) => l.includes('"decision":"ALLOW"')).length).toBe(1);
    } finally {
      await proxy.stop();
      targetServer.stop(true);
    }
  });

  test("3. Credential isolation keeps Playwright 100% credential-free and scopes CLI worker env strictly", () => {
    const fakeAnthropic = ["ant", "h-key-123"].join("");
    const fakeOpenAi = ["op", "enai-key-456"].join("");
    const fakeAws = ["AK", "IA", "SECRET999999"].join("");

    const sourceEnv = {
      ANTHROPIC_API_KEY: fakeAnthropic,
      OPENAI_API_KEY: fakeOpenAi,
      AWS_SECRET_ACCESS_KEY: fakeAws,
      EXTRA_SAFE: "yes",
    };

    const pwCreds = prepareSandboxCredentials("playwright", { sourceEnv });
    expect(pwCreds.env).toEqual({});
    expect(pwCreds.mounts).toEqual([]);
    pwCreds.cleanup();

    const claudeCreds = prepareSandboxCredentials("claude", { sourceEnv, passEnv: ["EXTRA_SAFE"] });
    expect(claudeCreds.env).toEqual({ ANTHROPIC_API_KEY: fakeAnthropic, EXTRA_SAFE: "yes" });
    expect(claudeCreds.env.OPENAI_API_KEY).toBeUndefined();
    expect(claudeCreds.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    claudeCreds.cleanup();
  });

  test("4. Container sandbox builder enforces hardened flags, fails closed on missing engine or macOS runsc, and integrates with factory doctor", async () => {
    const tmp = makeTempDir("sdd-sbx-inv-");

    // 4a. Credential-free Playwright with --network=none
    const pwInv = await prepareContainerSandboxInvocation({
      engine: "docker",
      provider: "playwright",
      workDir: tmp,
      workDirReadOnly: true,
      commandArgs: ["npx", "playwright", "test", "/work/tests/smoke.spec.ts"],
      networkMode: "none",
      skipDaemonProbe: true,
    });
    try {
      expect(pwInv.args).toContain("--cap-drop=ALL");
      expect(pwInv.args).toContain("--security-opt=no-new-privileges");
      expect(pwInv.args).toContain("--read-only");
      expect(pwInv.args).toContain("--network=none");
      expect(pwInv.args).toContain(`${path.resolve(tmp)}:/work:ro`);
      expect(pwInv.proxy).toBeUndefined();
    } finally {
      await pwInv.cleanup();
    }

    // 4b. Fail closed when requested engine is missing (NEVER falls back to host)
    await expect(
      prepareContainerSandboxInvocation({
        engine: "docker",
        provider: "claude",
        workDir: tmp,
        commandArgs: ["claude", "-p", "hi"],
        probeRunner: () => ({ ok: false, stdout: "", stderr: "docker not found" }),
      }),
    ).rejects.toThrow(SandboxUnavailableError);

    // 4c. Fail closed when --sandbox-runtime=runsc is requested on macOS (darwin)
    await expect(
      prepareContainerSandboxInvocation({
        engine: "docker",
        runtime: "runsc",
        provider: "claude",
        workDir: tmp,
        commandArgs: ["claude", "-p", "hi"],
        platform: "darwin",
        skipDaemonProbe: true,
      }),
    ).rejects.toThrow(SandboxUnavailableError);

    // 4d. Platform capability probing honestly distinguishes macOS vs Linux gVisor
    const macCap = probeSandboxCapabilities({
      preferredEngine: "docker",
      platform: "darwin",
      probeRunner: (cmd) =>
        cmd[1] === "--version"
          ? { ok: true, stdout: "Docker version 27.0.0", stderr: "" }
          : { ok: true, stdout: "seccomp|runc runsc", stderr: "" },
    });
    expect(macCap.available).toBe(true);
    expect(macCap.runscAvailable).toBe(false);
    expect(macCap.runscNote).toContain("Linux-only");

    const linuxCap = probeSandboxCapabilities({
      preferredEngine: "docker",
      platform: "linux",
      probeRunner: (cmd) =>
        cmd[1] === "--version"
          ? { ok: true, stdout: "Docker version 27.0.0", stderr: "" }
          : { ok: true, stdout: "rootless|runc runsc", stderr: "" },
    });
    expect(linuxCap.available).toBe(true);
    expect(linuxCap.rootless).toBe(true);
    expect(linuxCap.runscAvailable).toBe(true);

    // 4e. Factory doctor fails cleanly when runtime=runsc is configured but the engine only offers runc
    // (faked engine probe: the result must not depend on, or wait for, the host's Docker)
    const repo = createTempStarterRepo("sdd-doc-sbx-");
    tempDirs.push(repo);
    const proj = loadProject(repo);
    proj.config.factory = {
      ...(proj.config.factory ?? {}),
      driver: "mock",
      sandbox: { mode: "docker", runtime: "runsc" },
    };
    fs.writeFileSync(path.join(repo, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");
    const docReport = runFactoryDoctor(repo, loadProject(repo), {
      sandboxProbe: (cmd) => ({ ok: true, stdout: cmd[1] === "--version" ? "Docker version 27.0.0" : "seccomp|runc", stderr: "" }),
    });
    expect(docReport.sandbox?.available).toBe(true);
    expect(docReport.ok).toBe(false);
    expect(docReport.failures.some((f) => f.includes("[sandbox:runsc]"))).toBe(true);
  });

  test("5. Engine probes share one deadline: slow or hung Docker is reported, never waited on", () => {
    // Every command gets only what is left of the shared budget, and nothing runs once it is spent.
    const calls: Array<{ cmd: string; timeoutMs: number }> = [];
    const slow = probeSandboxCapabilities({
      budgetMs: 200,
      probeRunner: (cmd, timeoutMs) => {
        calls.push({ cmd: cmd.slice(0, 2).join(" "), timeoutMs });
        if (cmd[1] === "--version") {
          Bun.sleepSync(60);
          return { ok: true, stdout: "Docker version 27.0.0", stderr: "" };
        }
        Bun.sleepSync(timeoutMs + 5);
        return { ok: false, stdout: "", stderr: "", timedOut: true };
      },
    });
    expect(calls.map((c) => c.cmd)).toEqual(["docker --version", "docker info"]);
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(200);
    expect(calls[1]!.timeoutMs).toBeLessThanOrEqual(140);
    expect(slow.available).toBe(false);
    expect(slow.warnings).toEqual([
      "'docker' CLI found (Docker version 27.0.0), but daemon did not respond within the 200ms probe budget.",
      "'podman' was not checked: the 200ms probe budget was already used up.",
    ]);

    // A stopped daemon keeps its own, different message.
    const stopped = probeSandboxCapabilities({
      preferredEngine: "docker",
      probeRunner: (cmd) => ({ ok: cmd[1] === "--version", stdout: "Docker version 27.0.0", stderr: "" }),
    });
    expect(stopped.warnings).toEqual(["'docker' CLI found (Docker version 27.0.0), but daemon is not reachable."]);
  });

  test("6. `qa detect` returns promptly when the real docker binary hangs", () => {
    if (process.platform === "win32") return;
    const bin = makeTempDir("sdd-hung-docker-");
    fs.writeFileSync(path.join(bin, "docker"), "#!/bin/sh\n/bin/sleep 30\n", { mode: 0o755 });
    const t0 = performance.now();
    const proc = Bun.spawnSync(
      [process.execPath, path.join(REPO_ROOT, "src/qa-cli.ts"), "detect", "--root", makeTempDir("sdd-hung-repo-"), "--json"],
      { env: { PATH: bin, HOME: bin }, stdout: "pipe", stderr: "pipe", timeout: 15_000 },
    );
    expect(proc.exitCode).toBe(0);
    expect(performance.now() - t0).toBeLessThan(SANDBOX_DETECT_BUDGET_MS + 5_000);
    const { sandbox } = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(sandbox.available).toBe(false);
    expect(sandbox.warnings[0]).toContain("'docker' did not respond");
  }, 60_000);

  /** Puts a fake `docker` first on PATH for `fn`; `rmBody` is the shell body of `docker rm`. Its image is there, or nothing would start. */
  async function withFakeDocker(rmBody: string, fn: () => Promise<void>): Promise<void> {
    const bin = makeTempDir("sdd-fake-docker-");
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh\ncase "$1" in\n--version) echo "Docker version 27.0.0" ;;\ninfo) echo "seccomp|runc" ;;\nimage) echo "sha256:${"a".repeat(64)}" ;;\nrun) exec /bin/sleep 30 ;;\nrm) ${rmBody} ;;\nesac\n`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${prevPath ?? ""}`;
    try {
      await fn();
    } finally {
      process.env.PATH = prevPath;
    }
  }

  test("7. A slow container removal on watchdog timeout never blocks other workers, and is finished before the driver returns", async () => {
    if (process.platform === "win32") return;
    const work = makeTempDir("sdd-slow-rm-");
    const removedLog = path.join(work, "removed.txt");
    await withFakeDocker(`/bin/sleep 2; echo "$2 $3" > "${removedLog}"`, async () => {
      let lastTick = performance.now();
      let longestStallMs = 0;
      const tick = () => {
        const now = performance.now();
        longestStallMs = Math.max(longestStallMs, now - lastTick);
        lastTick = now;
      };
      const ticker = setInterval(tick, 20);
      try {
        const res = await new ClaudeCliDriver().dispatch({
          runId: "run-slow-rm",
          role: "implementer",
          stage: "implementation",
          model: "claude-sonnet-4-6",
          effort: "session",
          cwd: work,
          workerPreamblePath: "",
          pointers: [],
          objective: "noop",
          timeoutMs: 300,
          killGraceMs: 100,
          sandbox: { mode: "docker", network: { mode: "none" } },
        });
        expect(res.ok).toBe(false);
        expect(res.timeoutKind).toBe("wall");
      } finally {
        clearInterval(ticker);
        tick(); // a freeze right before the driver returns would otherwise go unmeasured
      }
      expect(longestStallMs).toBeLessThan(1_000);
      expect(fs.readFileSync(removedLog, "utf8")).toMatch(/^-f sdd-sbx-claude-/);
    });
  }, 60_000);

  test("8. A container removal that never finishes is abandoned at its limit with a warning", async () => {
    if (process.platform === "win32") return;
    await withFakeDocker("/bin/sleep 30", async () => {
      const written: string[] = [];
      const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
      const t0 = performance.now();
      try {
        expect(await forceRemoveSandboxContainer("docker", "sdd-sbx-test-1", 400)).toBe(false);
      } finally {
        stderr.mockRestore();
      }
      expect(performance.now() - t0).toBeLessThan(3_000);
      expect(written.join("")).toContain("'docker rm -f sdd-sbx-test-1' did not finish within 400ms; the container may still be running");
    });
    await withFakeDocker("echo 'Error response from daemon: No such container: sdd-sbx-test-2' >&2; exit 1", async () => {
      // Explicit missing-container response (`run --rm` won the race) is confirmed gone.
      expect(await forceRemoveSandboxContainer("docker", "sdd-sbx-test-2")).toBe(true);
    });
    await withFakeDocker("exit 1", async () => {
      // Ambiguous failure (empty stderr on rm -f and inspect) MUST return false so the stage is quarantined.
      expect(await forceRemoveSandboxContainer("docker", "sdd-sbx-test-3")).toBe(false);
    });
  }, 60_000);
});
