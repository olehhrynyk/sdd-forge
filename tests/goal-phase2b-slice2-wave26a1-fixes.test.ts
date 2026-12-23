import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResourceGovernor, type HostCapacitySnapshot, type ResourceLeaseHandle } from "../src/factory/resource-governor.ts";
import { isParallelUnsafePattern, nextBatch, outputPathsMayOverlap } from "../src/goal/plan.ts";
import type { GoalGroupSpec } from "../src/goal/types.ts";

const dirs: string[] = [];
const leases: ResourceLeaseHandle[] = [];
const inherited = process.env.SDD_HEAVY_LEASE_ID;

afterEach(() => {
  if (inherited === undefined) delete process.env.SDD_HEAVY_LEASE_ID;
  else process.env.SDD_HEAVY_LEASE_ID = inherited;
  for (const lease of leases.splice(0)) lease.release();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function host(over: Partial<HostCapacitySnapshot> = {}, isGroupAlive?: (pid: number) => boolean) {
  delete process.env.SDD_HEAVY_LEASE_ID;
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-release-"));
  dirs.push(targetDir);
  const governor = new ResourceGovernor({
    stateDir: targetDir,
    pollIntervalMs: 20,
    isGroupAlive,
    probeHost: () => ({
      platform: process.platform, enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 0,
      totalMemoryBytes: 32 * 1024 ** 3, availableMemoryBytes: 16 * 1024 ** 3, memoryPressure: "normal",
      freeDiskBytes: 100 * 1024 ** 3, sampledAt: new Date().toISOString(), ...over,
    }),
  });
  return async (owner: string, maxParallel = 1, maxWaitMs = 0) => {
    const lease = await governor.acquireHeavySlot({ targetDir, owner, maxParallel, maxWaitMs });
    leases.push(lease);
    return lease;
  };
}

function rows(lease: ResourceLeaseHandle) {
  const db = new Database(lease.slotPath, { readonly: true });
  try {
    return db.query("SELECT slot_name, parent_lease_id, relinquished_at FROM heavy_leases ORDER BY slot_name").all();
  } finally {
    db.close();
  }
}

const worker = () => Bun.spawn(["sleep", "60"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });

describe("relinquished heavy slots", () => {
  test("a new child can attach during the liveness probe and prevents deletion under the write lock", async () => {
    let nested: ResourceLeaseHandle;
    const acquire = host({}, () => {
      nested.attachWorker!(process.pid);
      return false;
    });
    const parent = await acquire("parent");
    parent.attachWorker!(process.pid);
    process.env.SDD_HEAVY_LEASE_ID = parent.leaseId;
    nested = await acquire("child");
    delete process.env.SDD_HEAVY_LEASE_ID;
    parent.release();
    expect(rows(parent)).toEqual([
      { slot_name: "heavy-slot-0", parent_lease_id: null, relinquished_at: expect.any(String) },
      { slot_name: expect.stringMatching(/^nested-/), parent_lease_id: parent.leaseId, relinquished_at: null },
    ]);
    nested.release();
    expect(rows(parent)).toEqual([]);
  });

  test.each(["parent", "child"])("releasing %s first keeps the slot until the detached nested worker exits", async (first) => {
    const acquire = host();
    const parent = await acquire("parent");
    const outer = worker();
    const inner = worker();
    try {
      parent.attachWorker!(outer.pid);
      process.env.SDD_HEAVY_LEASE_ID = parent.leaseId;
      const child = await acquire("child");
      delete process.env.SDD_HEAVY_LEASE_ID;
      expect(child.inherited).toBe(true);
      child.attachWorker!(inner.pid);
      outer.kill();
      await outer.exited;
      const order = first === "parent" ? [parent, child] : [child, parent];
      for (const lease of order) {
        lease.release();
        await expect(acquire("contender")).rejects.toMatchObject({ problem: "busy" });
      }
      expect(rows(parent)).toEqual([
        { slot_name: "heavy-slot-0", parent_lease_id: null, relinquished_at: expect.any(String) },
        { slot_name: expect.stringMatching(/^nested-/), parent_lease_id: parent.leaseId, relinquished_at: expect.any(String) },
      ]);
      inner.kill();
      await inner.exited;
      const next = await acquire("next", 1, 5000);
      expect(next.slotName).toBe("heavy-slot-0");
      expect(rows(next)).toHaveLength(1);
    } finally {
      for (const proc of [outer, inner]) {
        if (proc.exitCode === null && !proc.signalCode) proc.kill();
        await proc.exited;
      }
    }
  }, 15_000);

  test("an unreleased child holds its parent after both workers exit, then frees both rows immediately", async () => {
    const acquire = host();
    const parent = await acquire("parent");
    const proc = worker();
    try {
      parent.attachWorker!(proc.pid);
      process.env.SDD_HEAVY_LEASE_ID = parent.leaseId;
      const child = await acquire("child");
      delete process.env.SDD_HEAVY_LEASE_ID;
      child.attachWorker!(proc.pid);
      proc.kill();
      await proc.exited;
      parent.release();
      await expect(acquire("contender")).rejects.toMatchObject({ problem: "busy" });
      child.release();
      expect(rows(parent)).toEqual([]);
    } finally {
      if (proc.exitCode === null && !proc.signalCode) proc.kill();
      await proc.exited;
    }
  });

  test("a root worker holds the slot after its owner releases it", async () => {
    const acquire = host();
    const root = await acquire("root");
    const proc = worker();
    try {
      root.attachWorker!(proc.pid);
      root.release();
      await expect(acquire("contender")).rejects.toMatchObject({ problem: "busy" });
    } finally {
      proc.kill();
      await proc.exited;
    }
    expect((await acquire("next", 1, 5000)).slotName).toBe("heavy-slot-0");
  });

  test.each<[string, Partial<HostCapacitySnapshot>]>([
    ["an idle single core", { cpuCores: 1 }],
    ["unknown free disk", { freeDiskBytes: null }],
  ])("%s allows just the first lane", async (_name, over) => {
    const acquire = host(over);
    const first = await acquire("first", 4);
    expect(first.slotName).toBe("heavy-slot-0");
    await expect(acquire("second", 4)).rejects.toMatchObject({ problem: "busy" });
    first.release();
    expect((await acquire("next", 4)).slotName).toBe("heavy-slot-0");
  });
});

describe("parallel plan conflicts", () => {
  test.each([
    "package*.json", "bun.lo?k", "app/.sd*/a", "sub/.s?d/x", ".s*", "**/.sd*", "sub/package?.json",
    "sub/*.lock", "pkg/pyproj*toml", "pkg/go.s?m", "pkg/requirements/dev*.txt", "pkg/req*dev.t?t", "pkg/ſetup.py",
  ])("%s can touch protected files", (pattern) => {
    expect(isParallelUnsafePattern(pattern)).toBe(true);
    expect(outputPathsMayOverlap([pattern], ["other/file.ts"])).toBe(true);
  });

  test.each([["ſet.ts", "set.ts"], ["Kit/a", "kit/A"], ["straße", "STRASSE"], ["ẞ.ts", "ss.ts"]])(
    "%s and %s fold to the same path", (a, b) => expect(outputPathsMayOverlap([a], [b])).toBe(true),
  );

  const group = (id: string, output: string): GoalGroupSpec => ({
    id, engine: "direct-fix", title: id, objective: id, outcome_ids: [], output_paths: [output],
  });
  const a = group("a", "src/**");
  const b: GoalGroupSpec = { ...group("b", "docs/b.md"), depends_on: [{ from: "a", reason: "artifact", ref: "src/v1.2" }] };
  const c = group("c", "src/a.ts");

  test("a missing path-like ref reads the producer's outputs in either batch order", () => {
    for (const pair of [[b, c], [c, b]]) {
      const batch = (exists: boolean, producer: GoalGroupSpec) => nextBatch(pair, new Set(["a"]), 2, {
        allGroups: [producer, ...pair],
        refExistsAtBase: (ref) => {
          expect(ref).toBe("src/v1.2");
          return exists;
        },
      });
      expect(batch(false, a)).toEqual([pair[0]]);
      expect(batch(false, { ...a, output_paths: undefined })).toEqual([pair[0]]);
      expect(batch(true, a)).toEqual(pair);
    }
  });

  test("a proven ref is read even outside the producer's declared outputs", () => {
    const writer = group("c", "src/v1.2");
    expect(nextBatch([group("a", "elsewhere"), b, writer], new Set(["a"]), 2, { refExistsAtBase: () => true })).toEqual([b]);
  });

  test("a reader is probed once per batch, even when compared with several writers", () => {
    const d = group("d", "src/d.ts");
    let probes = 0;
    const batch = (exists: boolean) => nextBatch([a, b, c, d], new Set(["a"]), 3, {
      refExistsAtBase: () => {
        probes++;
        return exists;
      },
    });
    expect(batch(true)).toEqual([b, c, d]);
    expect(batch(false)).toEqual([b]);
    expect(probes).toBe(2);
  });
});
