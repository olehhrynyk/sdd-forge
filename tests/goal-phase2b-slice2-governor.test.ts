import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResourceGovernor, type HostCapacitySnapshot, type ResourceGovernorOptions, type ResourceLeaseHandle } from "../src/factory/resource-governor.ts";
import { getProcessStartTime, isProcessAliveWithIdentity, isProcessGroupAlive } from "../src/goal/store.ts";

const GIB = 1024 ** 3;
const GOVERNOR = path.resolve(import.meta.dir, "../src/factory/resource-governor.ts");
const STORE = path.resolve(import.meta.dir, "../src/goal/store.ts");

const dirs: string[] = [];
const pids: number[] = [];
const inheritedBefore = process.env.SDD_HEAVY_LEASE_ID;

afterEach(() => {
  if (inheritedBefore === undefined) delete process.env.SDD_HEAVY_LEASE_ID;
  else process.env.SDD_HEAVY_LEASE_ID = inheritedBefore;
  for (const pid of pids.splice(0)) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // Already gone
      }
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const newStateDir = (): string => {
  delete process.env.SDD_HEAVY_LEASE_ID;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-gov-"));
  dirs.push(dir);
  return dir;
};

const host = (over: Partial<HostCapacitySnapshot> = {}): HostCapacitySnapshot => ({
  platform: "darwin",
  enforcementTier: "host-unrestricted",
  cpuCores: 8,
  loadAvg1m: 1,
  totalMemoryBytes: 32 * GIB,
  availableMemoryBytes: 16 * GIB,
  memoryPressure: "normal",
  freeDiskBytes: 100 * GIB,
  sampledAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const governor = (stateDir: string, over: ResourceGovernorOptions = {}): ResourceGovernor =>
  new ResourceGovernor({ stateDir, pollIntervalMs: 20, probeHost: () => host(), ...over });

const dbPathOf = (stateDir: string): string => path.join(stateDir, "resource-governor", "governor.sqlite");
function rows<T = Record<string, unknown>>(stateDir: string, sql: string): T[] {
  const db = new Database(dbPathOf(stateDir));
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.query(sql).all() as T[];
  } finally {
    db.close();
  }
}
const waiters = (stateDir: string) => rows<{ owner: string; ticket: number }>(stateDir, "SELECT owner, ticket FROM heavy_waiters ORDER BY ticket");
const slots = (stateDir: string) => rows<{ slot_name: string }>(stateDir, "SELECT slot_name FROM heavy_leases ORDER BY slot_name").map((r) => r.slot_name);

async function until(what: string, holds: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(20);
  }
}

/** Runs code in a program of its own. The code prints one line of JSON. */
function start(code: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit", stdin: "ignore" });
  pids.push(proc.pid);
  const firstLine = async (): Promise<any> => {
    let text = "";
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      text += new TextDecoder().decode(chunk);
      if (text.includes("\n")) break;
    }
    return JSON.parse(text.split("\n")[0]);
  };
  return { proc, firstLine };
}

const inOtherProgram = (stateDir: string, rest: string): string => `
  const { ResourceGovernor } = await import(${JSON.stringify(GOVERNOR)});
  const stateDir = ${JSON.stringify(stateDir)};
  const gov = new ResourceGovernor({ stateDir, pollIntervalMs: 20, probeHost: () => (${JSON.stringify(host())}) });
  ${rest}
`;

/** A program that takes the slot, starts a detached worker, and then never gives the slot back. */
const holder = (stateDir: string, env: Record<string, string> = {}, worker?: string[]) =>
  start(
    inOtherProgram(
      stateDir,
      `
      const lease = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "holder" });
      let workerPid = null;
      ${worker ? `const worker = Bun.spawn(${JSON.stringify(worker)}, { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }); workerPid = worker.pid; lease.attachWorker(workerPid);` : ""}
      console.log(JSON.stringify({ leaseId: lease.leaseId, workerPid }));
      setInterval(() => {}, 1000);
      `,
    ),
    env,
  );

describe("Process identity", () => {
  test("the start time of a process is the same text in every time zone and locale", async () => {
    const code = `
      const { getProcessStartTime, isProcessAliveWithIdentity } = await import(${JSON.stringify(STORE)});
      const text = getProcessStartTime(${process.pid});
      console.log(JSON.stringify({ text, alive: isProcessAliveWithIdentity(${process.pid}, ${JSON.stringify(getProcessStartTime(process.pid))}) }));
    `;
    const here = getProcessStartTime(process.pid);
    expect(here).toBeTruthy();
    const elsewhere: Record<string, string>[] = [{ TZ: "America/Los_Angeles" }, { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8" }, { TZ: "Asia/Kathmandu", LANG: "uk_UA.UTF-8" }];
    for (const env of elsewhere) {
      expect(await start(code, env).firstLine()).toEqual({ text: here, alive: true });
    }
  });

  test("a start time that an earlier version wrote in its own time zone still names the process", async () => {
    const code = `
      const { isProcessAliveWithIdentity } = await import(${JSON.stringify(STORE)});
      const before = Bun.spawnSync(["ps", "-o", "lstart=", "-p", "${process.pid}"], { env: process.env }).stdout.toString().trim();
      console.log(JSON.stringify({ before, alive: isProcessAliveWithIdentity(${process.pid}, before) }));
    `;
    const seen = await start(code, { TZ: "Asia/Tokyo", LC_ALL: "C" }).firstLine();
    expect(seen.before).not.toBe(getProcessStartTime(process.pid));
    expect(seen.alive).toBe(true);
  });

  test("a number that now belongs to another process, also as the head of a group, is not the process", () => {
    const other = Bun.spawn(["sleep", "30"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    pids.push(other.pid);
    const real = getProcessStartTime(other.pid);
    expect(isProcessGroupAlive(other.pid, real)).toBe(true);
    expect(isProcessAliveWithIdentity(other.pid, "Mon Jan  1 00:00:00 2024")).toBe(false);
    expect(isProcessGroupAlive(other.pid, "Mon Jan  1 00:00:00 2024")).toBe(false);
  });
});

describe("The database", () => {
  test("a database of the single-slot version is extended, and its lease keeps slot 0", async () => {
    const stateDir = newStateDir();
    fs.mkdirSync(path.dirname(dbPathOf(stateDir)), { recursive: true });
    const old = new Database(dbPathOf(stateDir), { create: true });
    old.exec(`CREATE TABLE heavy_leases (slot_name TEXT PRIMARY KEY, lease_id TEXT NOT NULL, owner TEXT NOT NULL, host TEXT NOT NULL,
      pid INTEGER NOT NULL, process_start_time TEXT, acquired_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL);`);
    old
      .query("INSERT INTO heavy_leases VALUES ('heavy-slot-0', 'lease-old', 'old', ?, ?, ?, 't', 't')")
      .run(os.hostname(), process.pid, getProcessStartTime(process.pid));
    old.close();

    const gov = governor(stateDir);
    await expect(gov.acquireHeavySlot({ targetDir: stateDir, owner: "new", maxWaitMs: 0 })).rejects.toThrow(/Timed out/);
    const second = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "new", maxParallel: 2, runId: "run-1", groupId: "g-1" });
    expect(second.slotName).toBe("heavy-slot-1");
    expect(rows(stateDir, "SELECT lease_id, run_id, group_id, worker_pid, parent_lease_id FROM heavy_leases ORDER BY slot_name")).toEqual([
      { lease_id: "lease-old", run_id: null, group_id: null, worker_pid: null, parent_lease_id: null },
      { lease_id: second.leaseId, run_id: "run-1", group_id: "g-1", worker_pid: null, parent_lease_id: null },
    ]);
    second.release();
    expect(slots(stateDir)).toEqual(["heavy-slot-0"]);
  });

  test("programs that start at the same time on a new database all get their turn", async () => {
    const stateDir = newStateDir();
    const code = inOtherProgram(
      stateDir,
      `const lease = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "p" + process.pid }); await Bun.sleep(20); lease.release(); console.log(JSON.stringify(lease.slotName));`,
    );
    const seen = await Promise.all(Array.from({ length: 6 }, () => start(code).firstLine()));
    expect(seen).toEqual(Array(6).fill("heavy-slot-0"));
    expect(slots(stateDir)).toEqual([]);
    expect(waiters(stateDir)).toEqual([]);
  }, 30_000);
});

describe("Who holds a slot", () => {
  test("a program in another time zone does not take over a live lease (finding 6)", async () => {
    const stateDir = newStateDir();
    const held = await holder(stateDir, { TZ: "America/Los_Angeles" }).firstLine();
    const thief = start(
      inOtherProgram(
        stateDir,
        `const got = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "thief", maxWaitMs: 150 }).then(() => "stolen", (e) => e.problem); console.log(JSON.stringify(got));`,
      ),
      { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8" },
    );
    expect(await thief.firstLine()).toBe("busy");
    expect(rows(stateDir, "SELECT lease_id FROM heavy_leases")).toEqual([{ lease_id: held.leaseId }]);
  }, 30_000);

  test("after SIGKILL the slot stays taken while the detached worker lives", async () => {
    const stateDir = newStateDir();
    const { proc, firstLine } = holder(stateDir, {}, ["sleep", "60"]);
    const { leaseId, workerPid } = await firstLine();
    pids.push(workerPid);
    expect(rows(stateDir, "SELECT worker_pid, worker_start_time FROM heavy_leases")).toEqual([{ worker_pid: workerPid, worker_start_time: getProcessStartTime(workerPid) }]);
    proc.kill("SIGKILL");
    await proc.exited;

    const gov = governor(stateDir);
    await expect(gov.acquireHeavySlot({ targetDir: stateDir, owner: "next", maxWaitMs: 200 })).rejects.toThrow(/Timed out/);
    expect(rows(stateDir, "SELECT lease_id FROM heavy_leases")).toEqual([{ lease_id: leaseId }]);

    process.kill(workerPid, "SIGKILL");
    const lease = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "next", maxWaitMs: 10_000 });
    expect(lease.slotName).toBe("heavy-slot-0");
    expect(rows(stateDir, "SELECT owner FROM heavy_leases")).toEqual([{ owner: "next" }]);
    lease.release();
  }, 30_000);

  test("what the worker started in its group counts too, also when the worker itself is gone", async () => {
    const stateDir = newStateDir();
    // The shell ends at once, and `sleep` stays in its group
    const { proc, firstLine } = holder(stateDir, {}, ["sh", "-c", "sleep 60 & sleep 0.5"]);
    const { workerPid } = await firstLine();
    pids.push(workerPid);
    proc.kill("SIGKILL");
    await proc.exited;
    await until("the shell ends", () => !isProcessAliveWithIdentity(workerPid));

    const gov = governor(stateDir);
    await expect(gov.acquireHeavySlot({ targetDir: stateDir, owner: "next", maxWaitMs: 100 })).rejects.toThrow(/Timed out/);
    process.kill(-workerPid, "SIGKILL");
    (await gov.acquireHeavySlot({ targetDir: stateDir, owner: "next", maxWaitMs: 10_000 })).release();
  }, 30_000);

  test("processes are looked at outside a write transaction", async () => {
    const stateDir = newStateDir();
    const first = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    let looked = 0;
    const gov = governor(stateDir, {
      isAlive: () => {
        // Would fail with "database is locked" inside one
        const db = new Database(dbPathOf(stateDir));
        db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; COMMIT;");
        db.close();
        looked++;
        return true;
      },
    });
    await expect(gov.acquireHeavySlot({ targetDir: stateDir, owner: "b", maxWaitMs: 60 })).rejects.toThrow(/Timed out/);
    expect(looked).toBeGreaterThan(0);
    first.release();
  });

  test("release can be repeated, and a late one takes nothing from the next holder", async () => {
    const stateDir = newStateDir();
    const gov = governor(stateDir);
    const first = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    first.release();
    const second = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "b" });
    first.release();
    first.attachWorker!(process.pid);
    expect(rows(stateDir, "SELECT lease_id, worker_pid FROM heavy_leases")).toEqual([{ lease_id: second.leaseId, worker_pid: null }]);
    second.release();
  });
});

describe("Several slots", () => {
  test("two run at once, and the others follow in the order in which they came", async () => {
    const stateDir = newStateDir();
    const order: string[] = [];
    const take = (owner: string) =>
      governor(stateDir)
        .acquireHeavySlot({ targetDir: stateDir, owner, maxParallel: 2 })
        .then((lease) => (order.push(owner), lease));
    const a = await take("a");
    const b = await take("b");
    expect([a.slotName, b.slotName]).toEqual(["heavy-slot-0", "heavy-slot-1"]);
    const c = take("c");
    const d = take("d");
    expect(waiters(stateDir).map((w) => w.owner)).toEqual(["c", "d"]);
    await Bun.sleep(100);
    expect(order).toEqual(["a", "b"]);
    // One row each, however often they looked
    expect(waiters(stateDir).map((w) => w.owner)).toEqual(["c", "d"]);

    a.release();
    const leaseC = await c;
    expect(leaseC.slotName).toBe("heavy-slot-0");
    await Bun.sleep(80);
    expect(order).toEqual(["a", "b", "c"]);
    b.release();
    const leaseD = await d;
    expect(leaseD.slotName).toBe("heavy-slot-1");
    leaseC.release();
    leaseD.release();
    expect(slots(stateDir)).toEqual([]);
    expect(waiters(stateDir)).toEqual([]);
  });

  test("nobody overtakes the first in the queue, also not when there is a free slot", async () => {
    const stateDir = newStateDir();
    const a = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    const serial = governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "serial" });
    await expect(governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "late", maxParallel: 2, maxWaitMs: 60 })).rejects.toThrow(/Timed out/);
    a.release();
    (await serial).release();
  });

  test("a waiter whose program died does not hold up the queue", async () => {
    const stateDir = newStateDir();
    const a = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    const { proc } = start(inOtherProgram(stateDir, `await gov.acquireHeavySlot({ targetDir: stateDir, owner: "dies" });`));
    await until("the other program waits", () => waiters(stateDir).length === 1);
    proc.kill("SIGKILL");
    await proc.exited;
    a.release();
    const b = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "b", maxWaitMs: 5_000 });
    expect(waiters(stateDir)).toEqual([]);
    b.release();
  }, 30_000);

  test.each<[string, Partial<HostCapacitySnapshot>]>([
    ["memory pressure is warn", { memoryPressure: "warn" }],
    ["memory pressure is critical", { memoryPressure: "critical" }],
    ["memory pressure is unknown", { memoryPressure: "unknown" }],
    ["the load is as high as the number of cores", { loadAvg1m: 8 }],
    ["there is no disk space for two", { freeDiskBytes: 10 * GIB - 1 }],
    ["there is no memory for two", { availableMemoryBytes: 2 * GIB - 1 }],
  ])("no second one when %s", async (_name, over) => {
    const stateDir = newStateDir();
    const first = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a", maxParallel: 2 });
    const reasons: string[] = [];
    let snap = host(over);
    const gov = governor(stateDir, { minFreeDiskBytes: 5 * GIB, minAvailableMemoryBytes: GIB, probeHost: () => snap, onWaiting: (r) => reasons.push(r) });
    await expect(gov.acquireHeavySlot({ targetDir: stateDir, owner: "b", maxParallel: 2, maxWaitMs: 60 })).rejects.toThrow(/Timed out/);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toStartWith("WAITING_FOR_RESOURCES: no room for 2 at once");

    // It goes ahead as soon as there is room
    const waiting = gov.acquireHeavySlot({ targetDir: stateDir, owner: "b", maxParallel: 2, maxWaitMs: 5_000 });
    snap = host({ freeDiskBytes: 10 * GIB, availableMemoryBytes: 2 * GIB, loadAvg1m: 7.9 });
    (await waiting).release();
    first.release();
  });

  test("unknown available memory with normal pressure and enough disk allows a second one", async () => {
    const stateDir = newStateDir();
    const gov = governor(stateDir, { probeHost: () => host({ availableMemoryBytes: null }) });
    const both = [await gov.acquireHeavySlot({ targetDir: stateDir, owner: "a", maxParallel: 2 }), await gov.acquireHeavySlot({ targetDir: stateDir, owner: "b", maxParallel: 2 })];
    expect(slots(stateDir)).toEqual(["heavy-slot-0", "heavy-slot-1"]);
    for (const lease of both) lease.release();
  });

  test("the first one keeps its own rules, and a senseless maxParallel allows one", async () => {
    const stateDir = newStateDir();
    const busy = governor(stateDir, { probeHost: () => host({ memoryPressure: "warn", loadAvg1m: 99, freeDiskBytes: 5 * GIB }) });
    const first = await busy.acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    for (const maxParallel of [0, -1, Number.NaN, undefined]) {
      await expect(governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "b", maxParallel, maxWaitMs: 0 })).rejects.toThrow(/Timed out/);
    }
    first.release();
    const full = governor(stateDir, { probeHost: () => host({ memoryPressure: "critical" }) });
    await expect(full.acquireHeavySlot({ targetDir: stateDir, owner: "c", maxWaitMs: 0 })).rejects.toThrow(/Timed out/);
  });

  test("a disk that fills up while waiting stops the wait and leaves nothing behind", async () => {
    const stateDir = newStateDir();
    const first = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    let snap = host();
    const waiting = governor(stateDir, { probeHost: () => snap }).acquireHeavySlot({ targetDir: stateDir, owner: "b" });
    snap = host({ freeDiskBytes: GIB });
    first.release();
    await expect(waiting).rejects.toThrow(/Insufficient free disk space/);
    expect(waiters(stateDir)).toEqual([]);
  });

  test("two goals with two lanes each finish on two slots, in the order of the queue", async () => {
    const stateDir = newStateDir();
    const goals = [governor(stateDir), governor(stateDir)];
    const admitted: string[] = [];
    let live = 0;
    let most = 0;
    const lane = async (goal: number, name: string) => {
      const lease = await goals[goal].acquireHeavySlot({ targetDir: stateDir, owner: name, runId: `run-${goal}`, maxParallel: 2 });
      admitted.push(name);
      most = Math.max(most, ++live);
      await Bun.sleep(30);
      live--;
      lease.release();
    };
    const names: string[] = [];
    const lanes: Promise<void>[] = [];
    for (let round = 0; round < 3; round++) {
      for (const goal of [0, 1]) {
        for (const l of ["x", "y"]) {
          names.push(`g${goal}-${l}${round}`);
          lanes.push(lane(goal, names.at(-1)!));
        }
      }
    }
    await Promise.all(lanes);
    expect(admitted).toEqual(names);
    expect(most).toBe(2);
    expect(slots(stateDir)).toEqual([]);
    expect(waiters(stateDir)).toEqual([]);
  }, 30_000);
});

describe("AbortSignal", () => {
  test("ends the wait at once, and the one behind it moves up", async () => {
    const stateDir = newStateDir();
    const first = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    const stop = new AbortController();
    const slow = governor(stateDir, { pollIntervalMs: 60_000 }).acquireHeavySlot({ targetDir: stateDir, owner: "b", signal: stop.signal });
    const behind = governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "c" });
    expect(waiters(stateDir).map((w) => w.owner)).toEqual(["b", "c"]);
    const before = Date.now();
    stop.abort();
    await expect(slow).rejects.toMatchObject({ problem: "run-interrupted", message: expect.stringContaining("aborted") });
    expect(Date.now() - before).toBeLessThan(5_000);
    expect(waiters(stateDir).map((w) => w.owner)).toEqual(["c"]);
    first.release();
    (await behind).release();
    expect(slots(stateDir)).toEqual([]);
  });

  test("an aborted signal takes no slot, also when one is free", async () => {
    const stateDir = newStateDir();
    await expect(governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a", signal: AbortSignal.abort() })).rejects.toMatchObject({ problem: "run-interrupted" });
    const next = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "b", maxWaitMs: 0 });
    expect(waiters(stateDir)).toEqual([]);
    next.release();
  });

  test("an abort at the moment the slot becomes free leaks none", async () => {
    const stateDir = newStateDir();
    const first = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    const stop = new AbortController();
    const waiting = governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "b", signal: stop.signal });
    first.release();
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ problem: "run-interrupted" });
    expect(slots(stateDir)).toEqual([]);
    expect(waiters(stateDir)).toEqual([]);
  });
});

describe("A run inside another run", () => {
  const nest = async (stateDir: string, parent: ResourceLeaseHandle): Promise<ResourceLeaseHandle> => {
    process.env.SDD_HEAVY_LEASE_ID = parent.leaseId;
    try {
      return await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "nested", maxWaitMs: 0 });
    } finally {
      delete process.env.SDD_HEAVY_LEASE_ID;
    }
  };

  test("shares the slot, and gives nothing back that is not its own", async () => {
    const stateDir = newStateDir();
    const parent = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "parent" });
    const nested = await nest(stateDir, parent);
    expect(nested).toMatchObject({ leaseId: parent.leaseId, slotName: "heavy-slot-0", inherited: true, acquiredAt: parent.acquiredAt });
    expect(parent.inherited).toBe(false);
    expect(slots(stateDir)).toEqual(["heavy-slot-0", expect.stringMatching(/^nested-/)]);
    nested.release();
    nested.release();
    expect(rows(stateDir, "SELECT lease_id FROM heavy_leases")).toEqual([{ lease_id: parent.leaseId }]);
    parent.release();
    expect(slots(stateDir)).toEqual([]);
  });

  test("works across programs", async () => {
    const stateDir = newStateDir();
    const parent = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "parent" });
    const child = start(
      inOtherProgram(stateDir, `const l = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "child", maxWaitMs: 0 }); l.release(); console.log(JSON.stringify([l.leaseId, l.inherited]));`),
      { SDD_HEAVY_LEASE_ID: parent.leaseId, TZ: "Asia/Tokyo" },
    );
    expect(await child.firstLine()).toEqual([parent.leaseId, true]);
    expect(slots(stateDir)).toEqual(["heavy-slot-0"]);
    parent.release();
  }, 30_000);

  test("names its worker on its own row even before the parent attaches a worker", async () => {
    const stateDir = newStateDir();
    const parent = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "parent" });
    const early = await nest(stateDir, parent);
    const proc = Bun.spawn(["sleep", "60"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    pids.push(proc.pid);
    early.attachWorker!(proc.pid);
    expect(rows(stateDir, "SELECT worker_pid, worker_start_time FROM heavy_leases ORDER BY slot_name")).toEqual([
      { worker_pid: null, worker_start_time: null },
      { worker_pid: proc.pid, worker_start_time: getProcessStartTime(proc.pid) },
    ]);
    proc.kill();
    await proc.exited;
    early.release();

    const [worker, inner] = [1, 2].map(() => Bun.spawn(["sleep", "60"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
    pids.push(worker.pid, inner.pid);
    parent.attachWorker!(worker.pid);
    const nested = await nest(stateDir, parent);
    nested.attachWorker!(inner.pid);
    expect(rows(stateDir, "SELECT worker_pid, parent_lease_id FROM heavy_leases ORDER BY slot_name")).toEqual([
      { worker_pid: worker.pid, parent_lease_id: null },
      { worker_pid: inner.pid, parent_lease_id: parent.leaseId },
    ]);

    // It takes no slot: a second one still fits
    const other = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "other", maxParallel: 2, maxWaitMs: 0 });
    expect(other.slotName).toBe("heavy-slot-1");
    other.release();

    // The programs of the parent and of the nested run are gone. Either worker keeps the slot taken.
    const afterCrash = governor(stateDir, { isAlive: () => false });
    const isTaken = () => expect(afterCrash.acquireHeavySlot({ targetDir: stateDir, owner: "next", maxWaitMs: 0 })).rejects.toThrow(/Timed out/);
    await isTaken();
    worker.kill("SIGKILL");
    await worker.exited;
    await isTaken();
    inner.kill("SIGKILL");
    await inner.exited;
    const next = await afterCrash.acquireHeavySlot({ targetDir: stateDir, owner: "next", maxWaitMs: 5_000 });
    expect(rows(stateDir, "SELECT lease_id FROM heavy_leases")).toEqual([{ lease_id: next.leaseId }]);
    next.release();
    nested.release();
    parent.release();
  }, 30_000);

  test("a lease that is unknown or dead is not inherited", async () => {
    const stateDir = newStateDir();
    process.env.SDD_HEAVY_LEASE_ID = "lease-unknown";
    const own = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "a" });
    expect(own.inherited).toBe(false);
    expect(own.leaseId).not.toBe("lease-unknown");
    own.release();

    delete process.env.SDD_HEAVY_LEASE_ID;
    const { proc, firstLine } = holder(stateDir);
    const { leaseId } = await firstLine();
    proc.kill("SIGKILL");
    await proc.exited;
    process.env.SDD_HEAVY_LEASE_ID = leaseId;
    const next = await governor(stateDir).acquireHeavySlot({ targetDir: stateDir, owner: "b", maxWaitMs: 5_000 });
    expect(next.inherited).toBe(false);
    expect(rows(stateDir, "SELECT lease_id FROM heavy_leases")).toEqual([{ lease_id: next.leaseId }]);
    next.release();
  }, 30_000);
});
