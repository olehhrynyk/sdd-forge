import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResourceGovernor, type ResourceGovernorOptions, type ResourceLeaseHandle } from "../src/factory/resource-governor.ts";
import { matchesAllowedOutputPath } from "../src/factory/scope-guard.ts";
import { isParallelUnsafePattern, nextBatch, outputPathsMayOverlap } from "../src/goal/plan.ts";
import { getProcessStartTime } from "../src/goal/store.ts";
import type { GoalGroupSpec } from "../src/goal/types.ts";

describe("inherited heavy slots", () => {
  const inherited = process.env.SDD_HEAVY_LEASE_ID;
  const leases: ResourceLeaseHandle[] = [];
  const workers: Bun.Subprocess[] = [];
  let dir: string;

  afterEach(async () => {
    if (inherited === undefined) delete process.env.SDD_HEAVY_LEASE_ID;
    else process.env.SDD_HEAVY_LEASE_ID = inherited;
    for (const worker of workers.splice(0)) {
      if (worker.exitCode === null && !worker.signalCode) worker.kill();
      await worker.exited;
    }
    for (const lease of leases.splice(0)) lease.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function host() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-inherit-"));
    return async (owner: string, parent?: ResourceLeaseHandle, options: ResourceGovernorOptions = {}) => {
      if (parent) process.env.SDD_HEAVY_LEASE_ID = parent.leaseId;
      else delete process.env.SDD_HEAVY_LEASE_ID;
      const governor = new ResourceGovernor({
        stateDir: dir,
        probeHost: () => ({
          platform: process.platform, enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 0,
          totalMemoryBytes: 32 * 1024 ** 3, availableMemoryBytes: 16 * 1024 ** 3, memoryPressure: "normal",
          freeDiskBytes: 100 * 1024 ** 3, sampledAt: new Date().toISOString(),
        }),
        ...options,
      });
      const lease = await governor.acquireHeavySlot({ targetDir: dir, owner, maxWaitMs: 0 });
      leases.push(lease);
      return lease;
    };
  }

  function worker() {
    const proc = Bun.spawn(["sleep", "60"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    workers.push(proc);
    return proc;
  }

  function rows(lease: ResourceLeaseHandle) {
    const db = new Database(lease.slotPath, { readonly: true });
    try {
      return db.query<Record<string, unknown>, []>("SELECT * FROM heavy_leases ORDER BY slot_name").all();
    } finally {
      db.close();
    }
  }

  test("the holder survives parent release before attachment and keeps the slot until the detached worker exits", async () => {
    const acquire = host();
    const parent = await acquire("parent");
    const outer = worker();
    parent.attachWorker!(outer.pid);
    const child = await acquire("child", parent);
    expect(child.inherited).toBe(true);
    const holder = rows(parent)[1];
    expect(holder).toMatchObject({
      lease_id: expect.stringMatching(/^nested-/), parent_lease_id: parent.leaseId, owner: "child",
      pid: process.pid, process_start_time: getProcessStartTime(process.pid), worker_pid: null, relinquished_at: null,
    });

    outer.kill();
    await outer.exited;
    parent.release();
    await expect(acquire("before attachment")).rejects.toMatchObject({ problem: "busy" });
    const inner = worker();
    child.attachWorker!(inner.pid);
    child.release();
    child.release();
    expect(rows(parent)).toMatchObject([
      { lease_id: parent.leaseId, worker_pid: outer.pid, relinquished_at: expect.any(String) },
      { ...holder, worker_pid: inner.pid, worker_start_time: getProcessStartTime(inner.pid), relinquished_at: expect.any(String) },
    ]);
    await expect(acquire("after release")).rejects.toMatchObject({ problem: "busy" });
    inner.kill();
    await inner.exited;
    const next = await acquire("next");
    expect(next.slotName).toBe(parent.slotName);
    expect(rows(next)).toHaveLength(1);
  }, 15_000);

  test("a parent removed during the liveness check cannot grant an inherited handle", async () => {
    const acquire = host();
    const parent = await acquire("parent");
    const child = await acquire("child", parent, { isAlive: () => {
      parent.release();
      return true;
    } });
    expect(child.inherited).toBe(false);
    expect(child.leaseId).not.toBe(parent.leaseId);
    expect(rows(child)).toMatchObject([{ lease_id: child.leaseId, parent_lease_id: null }]);
  });

  test.each(["root", "child", "family"])("attachment fails closed after deletion of the %s", async (missing) => {
    const acquire = host();
    const parent = await acquire("parent");
    const child = await acquire("child", parent);
    const db = new Database(parent.slotPath);
    try {
      if (missing === "family") db.exec("DELETE FROM heavy_leases");
      else db.query("DELETE FROM heavy_leases WHERE owner = ?").run(missing === "root" ? "parent" : "child");
    } finally {
      db.close();
    }
    const before = rows(parent);
    expect(() => child.attachWorker!(process.pid)).toThrow(/lease/i);
    expect(rows(parent)).toEqual(before);
  });

  test("the last unattached holder frees its relinquished root", async () => {
    const acquire = host();
    const parent = await acquire("parent");
    const first = await acquire("first", parent);
    const second = await acquire("second", parent);
    parent.release();
    first.release();
    await expect(acquire("contender")).rejects.toMatchObject({ problem: "busy" });
    second.release();
    expect(rows(parent)).toEqual([]);
  });
});

describe("parallel output patterns", () => {
  test.each([
    ["app/s**/a", "app/sub/.sdd/a"],
    ["app/x**.json", "app/x/package.json"],
    ["app/**.lock", "app/sub/bun.lock"],
    ["app/**suffix.ts", "app/.sdd/suffix.ts"],
    ["app/ab**cd/file.ts", "app/ab/.sdd/cd/file.ts"],
    ["app/***/file.ts", "app/sub/.sdd/file.ts"],
    ["app/**/file.ts", "app/.sdd/file.ts"],
    ["app/x*/**", "app/x/package.json"],
    ["app/x?/*", "app/xy/go.sum"],
    ["app/*.lock", "app/bun.lock"],
    ["app/*.json", "app/package.json"],
  ])("%s admits %s through the scope guard and must run alone", (pattern, file) => {
    expect(matchesAllowedOutputPath(file, [pattern])).toBe(true);
    expect(isParallelUnsafePattern(pattern)).toBe(true);
    expect(outputPathsMayOverlap([pattern], ["docs/a.md"])).toBe(true);
  });

  test.each(["src/a/*.ts", "lib/y/**", "src/a/**", "app/x?.ts"])("%s stays comparable", (pattern) => {
    expect(isParallelUnsafePattern(pattern)).toBe(false);
    expect(outputPathsMayOverlap([pattern], ["docs/a.md"])).toBe(false);
  });
});

describe("artifact refs absent at the batch base", () => {
  const group = (id: string, output: string): GoalGroupSpec => ({
    id, title: id, engine: "direct-fix", objective: id, output_paths: [output], outcome_ids: [],
  });

  test.each(["src/version.txt", "./src//version.txt", "src/version info", "VERSION", "src/generated"])(
    "creating %s or modifying the producer conflicts in both orders", (ref) => {
      const a = group("a", "src/a.ts");
      const b: GoalGroupSpec = { ...group("b", "docs/b.md"), depends_on: [{ from: "a", reason: "artifact", ref }] };
      const created = ref === "src/generated" ? "src/generated/file.ts" : path.posix.normalize(ref);
      for (const output of [created, "src/a.ts", "src/unrelated.ts"]) {
        const c = group("c", output);
        for (const pair of [[b, c], [c, b]]) {
          const batch = (exists: boolean) => nextBatch([a, ...pair], new Set(["a"]), 2, { refExistsAtBase: () => exists });
          expect(batch(false)).toEqual(output === "src/unrelated.ts" ? pair : [pair[0]]);
          expect(batch(true)).toEqual(output === created ? [pair[0]] : pair);
        }
      }
    },
  );
});
