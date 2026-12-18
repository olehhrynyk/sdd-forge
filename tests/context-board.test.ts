import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAllEmittedFiles } from "../src/compiler.ts";
import {
  clearBoard,
  getUnreadBoardSnapshot,
  grepBoard,
  listBoardEntries,
  postBoardGist,
  setBoardActiveRunId,
  unfoldBoardGist,
} from "../src/factory/context-board.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import { loadProject } from "../src/loader.ts";
import { callMcpToolSync, listMcpToolsSync } from "../src/mcp-client.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");
const MCP_SERVER_SCRIPT = path.join(WORKSPACE_ROOT, "scripts/mcp/context-board-mcp.ts");

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-board-test-"));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  return dir;
}

describe("IMP-016: File-Backed DeLM Shared Context Board", () => {
  test("enforces typed length caps, anti-fluff evidence, secret blocking, and raw email PII blocking", () => {
    const repo = makeTempRepo();
    try {
      // Short gist > 120 chars rejected
      const tooLong = postBoardGist(repo, "init-1", {
        type: "FACT",
        body: "x".repeat(121),
        author: "worker-a",
      });
      expect(tooLong.ok).toBe(false);
      expect(tooLong.code).toBe("body_too_long");

      // PATCH_SUMMARY without evidence rejected
      const missingEv = postBoardGist(repo, "init-1", {
        type: "PATCH_SUMMARY",
        body: "Updated parser to handle empty CSV header.",
        author: "worker-a",
      });
      expect(missingEv.ok).toBe(false);
      expect(missingEv.code).toBe("missing_evidence");

      // Placeholder evidence rejected
      for (const placeholder of ["tbd", "pending", "unverified", "TODO", "n/a"]) {
        const badEv = postBoardGist(repo, "init-1", {
          type: "SUGGESTION",
          body: "Use strict numeric coercion in bronze loader.",
          evidence: placeholder,
          author: "worker-a",
        });
        expect(badEv.ok).toBe(false);
        expect(badEv.code).toBe("placeholder_evidence");
      }

      // Secret detected & blocked before disk write (assembled dynamically so staged secret scan stays clean)
      const syntheticGhToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      const secretPost = postBoardGist(repo, "init-1", {
        type: "OBSERVED",
        body: `Found token ${syntheticGhToken}`,
        author: "worker-a",
      });
      expect(secretPost.ok).toBe(false);
      expect(secretPost.code).toBe("secret_detected");

      // Raw email PII blocked before disk write (including inside detail spill)
      const piiPost = postBoardGist(repo, "init-1", {
        type: "FACT",
        body: "Checked fixture file.",
        detail: "Customer contact: alice.smith@acme-corp.com",
        author: "worker-a",
      });
      expect(piiPost.ok).toBe(false);
      expect(piiPost.code).toBe("pii_detected");

      // Valid PATCH_SUMMARY with concrete evidence succeeds
      const valid = postBoardGist(repo, "init-1", {
        type: "PATCH_SUMMARY",
        anchor: "src/parser.ts",
        body: "Handled UTF-8 BOM in CSV header.",
        evidence: "bun test tests/parser.test.ts -> 12 pass",
        detail: "Full stack trace and fixture diff details.",
        author: "worker-a",
      });
      expect(valid.ok).toBe(true);
      expect(valid.entry?.id).toBe("G1");
      expect(valid.entry?.hasDetail).toBe(true);

      const unfolded = unfoldBoardGist(repo, "init-1", "G1");
      expect(unfolded.found).toBe(true);
      expect(unfolded.detail).toContain("Full stack trace");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("handles (xN) deduplication, FAIL invalidation, CLAIM TTL expiry, and generation fencing", () => {
    const repo = makeTempRepo();
    try {
      const t0 = 1_700_000_000_000;
      setBoardActiveRunId(repo, "init-2", "run-gen-2");

      // Stale runId rejected
      const stale = postBoardGist(repo, "init-2", {
        type: "FACT",
        body: "Old generation note",
        author: "stale-worker",
        runId: "run-gen-1",
        nowMs: t0,
      });
      expect(stale.ok).toBe(false);
      expect(stale.code).toBe("stale_worker_session");

      // Duplicate FACT folds into (x2)
      const f1 = postBoardGist(repo, "init-2", {
        type: "FACT",
        anchor: "src/db.ts",
        body: "DuckDB requires explicit CAST for epoch timestamps",
        author: "worker-a",
        runId: "run-gen-2",
        nowMs: t0,
      });
      expect(f1.ok).toBe(true);
      const f2 = postBoardGist(repo, "init-2", {
        type: "FACT",
        anchor: "src/db.ts",
        body: "  duckdb requires explicit cast for epoch timestamps ",
        author: "worker-b",
        runId: "run-gen-2",
        nowMs: t0 + 1000,
      });
      expect(f2.ok).toBe(true);
      expect(f2.folded).toBe(true);
      expect(f2.count).toBe(2);

      // PATCH_SUMMARY later invalidated by same author's FAIL on same anchor
      const p1 = postBoardGist(repo, "init-2", {
        type: "PATCH_SUMMARY",
        anchor: "src/silver.sql",
        body: "Added dedup window query",
        evidence: "bun test -> 3 pass",
        author: "worker-a",
        runId: "run-gen-2",
        nowMs: t0 + 2000,
      });
      expect(p1.ok).toBe(true);
      const fail1 = postBoardGist(repo, "init-2", {
        type: "FAIL",
        anchor: "src/silver.sql",
        body: "Window query fails on NULL partition keys",
        author: "worker-a",
        runId: "run-gen-2",
        nowMs: t0 + 3000,
      });
      expect(fail1.ok).toBe(true);

      // CLAIM expires after TTL
      const claim = postBoardGist(repo, "init-2", {
        type: "CLAIM",
        anchor: "src/gold.sql",
        body: "Implementing gold daily rollup",
        author: "worker-c",
        runId: "run-gen-2",
        nowMs: t0,
      });
      expect(claim.ok).toBe(true);

      // Check live view 2 hours later (claim expired, patch superseded, fact folded x2)
      const active = listBoardEntries(repo, "init-2", {
        nowMs: t0 + 7_200_000,
        claimTtlSeconds: 3600,
      });
      expect(active.some((e) => e.type === "CLAIM")).toBe(false);
      expect(active.some((e) => e.type === "PATCH_SUMMARY")).toBe(false);
      const fact = active.find((e) => e.type === "FACT");
      expect(fact?.count).toBe(2);
      expect(active.some((e) => e.type === "FAIL")).toBe(true);

      // Grep still finds historical entries (including superseded/expired)
      const hist = grepBoard(repo, "init-2", "rollup");
      expect(hist.totalMatches).toBe(1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("cursor-based unread snapshots respect maxEntries & maxBytes caps and advance cursor", () => {
    const repo = makeTempRepo();
    try {
      for (let i = 1; i <= 6; i++) {
        const res = postBoardGist(repo, "init-3", {
          type: "OBSERVED",
          anchor: `src/mod${i}.ts`,
          body: `Observed runtime constraint #${i} in module ${i}`,
          author: `worker-${i}`,
        });
        expect(res.ok).toBe(true);
      }

      const snap1 = getUnreadBoardSnapshot(repo, "init-3", "reviewer-1", {
        maxEntries: 3,
        maxBytes: 1024,
      });
      expect(snap1.entries.length).toBe(3);
      expect(snap1.truncated).toBe(true);
      expect(snap1.rendered).toContain('<untrusted_peer_context_board scope="init-3">');
      expect(Buffer.byteLength(snap1.rendered, "utf8")).toBeLessThanOrEqual(1024);

      // Second read by same reader yields zero unread entries
      const snap2 = getUnreadBoardSnapshot(repo, "init-3", "reviewer-1");
      expect(snap2.entries.length).toBe(0);
      expect(snap2.rendered).toBe("");

      // New post becomes visible to reviewer-1 on next snapshot
      postBoardGist(repo, "init-3", {
        type: "FACT",
        body: "Wave 2 schema frozen",
        author: "worker-7",
      });
      const snap3 = getUnreadBoardSnapshot(repo, "init-3", "reviewer-1");
      expect(snap3.entries.length).toBe(1);
      expect(snap3.rendered).toContain("Wave 2 schema frozen");

      expect(clearBoard(repo, "init-3")).toBe(true);
      expect(listBoardEntries(repo, "init-3").length).toBe(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("handles concurrent writes across linked git worktrees with zero JSONL corruption", async () => {
    const repo = makeTempRepo();
    const wtDir = path.join(os.tmpdir(), `sdd-board-wt-${Date.now()}`);
    try {
      fs.writeFileSync(path.join(repo, "README.md"), "# test\n", "utf8");
      Bun.spawnSync(["git", "add", "."], { cwd: repo });
      Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=t@t.local", "commit", "-qm", "init"], { cwd: repo });
      Bun.spawnSync(["git", "worktree", "add", "-q", "-b", "wt-1", wtDir], { cwd: repo });

      const writes = Array.from({ length: 12 }, (_, idx) =>
        Promise.resolve().then(() =>
          postBoardGist(idx % 2 === 0 ? repo : wtDir, "shared-scope", {
            type: "OBSERVED",
            anchor: `file-${idx}.ts`,
            body: `Concurrent observation #${idx}`,
            author: `worker-${idx}`,
          }),
        ),
      );
      const results = await Promise.all(writes);
      expect(results.every((r) => r.ok)).toBe(true);
      // Both repo and linked worktree see all 12 entries via resolveRepoStateDir()
      expect(listBoardEntries(repo, "shared-scope").length).toBe(12);
      expect(listBoardEntries(wtDir, "shared-scope").length).toBe(12);
    } finally {
      Bun.spawnSync(["git", "worktree", "remove", "--force", wtDir], { cwd: repo });
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  test("opt-in stdio JSON-RPC 2.0 MCP server exposes board_post, board_snapshot, board_grep, board_unfold", () => {
    const repo = makeTempRepo();
    try {
      const serverCfg = {
        command: "bun",
        args: [MCP_SERVER_SCRIPT, "--root", repo, "--scope", "mcp-demo"],
        cwd: WORKSPACE_ROOT,
        timeoutMs: 8_000,
      };
      const listed = listMcpToolsSync(serverCfg);
      const toolNames = listed.map((t) => t.name).sort();
      expect(toolNames).toEqual(["board_grep", "board_post", "board_snapshot", "board_unfold"]);

      const posted = callMcpToolSync(serverCfg, "board_post", {
        type: "PATCH_SUMMARY",
        anchor: "src/app.ts",
        body: "Implemented retry jitter",
        evidence: "bun test tests/retry.test.ts -> 4 pass",
        detail: "Backoff base=100ms, cap=5000ms",
        author: "mcp-worker",
      });
      expect(posted.isError).toBe(false);
      expect(posted.text).toContain('"id": "G1"');

      const snap = callMcpToolSync(serverCfg, "board_snapshot", { reader_id: "mcp-reader" });
      expect(snap.isError).toBe(false);
      expect(snap.text).toContain("Implemented retry jitter");

      const unfolded = callMcpToolSync(serverCfg, "board_unfold", { id: "G1" });
      expect(unfolded.isError).toBe(false);
      expect(unfolded.text).toContain("Backoff base=100ms");

      const grepped = callMcpToolSync(serverCfg, "board_grep", { query: "jitter" });
      expect(grepped.isError).toBe(false);
      expect(grepped.text).toContain('"totalMatches": 1');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("orchestrator auto-posts Wave 1 PATCH_SUMMARY and injects bounded boardDigest into Wave 2 & reviewers", async () => {
    const tmp = createTempStarterRepo("sdd-board-orch-");
    try {
      Bun.spawnSync(["git", "init", "-q"], { cwd: tmp });
      const cfgPath = path.join(tmp, ".sdd/config.yaml");
      const rawCfg = fs.readFileSync(cfgPath, "utf8");
      const updatedCfg = /^factory:/m.test(rawCfg)
        ? rawCfg.replace(
            /^factory:/m,
            "factory:\n  context_board:\n    enabled: true\n    digest_enabled: true\n    mcp: true",
          )
        : `${rawCfg.trimEnd()}\n\nfactory:\n  context_board:\n    enabled: true\n    digest_enabled: true\n    mcp: true\n`;
      fs.writeFileSync(cfgPath, updatedCfg, "utf8");

      const proj = loadProject(tmp);
      // Verify opt-in MCP server is emitted only when mcp: true
      const emitted = buildAllEmittedFiles(proj);
      const mcpFile = emitted.find((f) => f.relativePath === ".mcp.json");
      expect(mcpFile?.content).toContain("sdd_context_board");

      // Prepare project at Stage 4 implementation with Wave 1 (T-1) -> Wave 2 (T-2)
      proj.context.stage.current = "implementation";
      proj.context.stage.status = "in_progress";
      proj.context.gates = {
        ...proj.context.gates,
        gate_1_discovery: { status: "approved", approvers: [{ actor: "t", role: "owner", at: new Date().toISOString() }] },
        gate_2_requirements: { status: "approved", approvers: [{ actor: "t", role: "owner", at: new Date().toISOString() }] },
        gate_3_spec: { status: "approved", approvers: [{ actor: "t", role: "owner", at: new Date().toISOString() }] },
        gate_4_plan: { status: "approved", approvers: [{ actor: "t", role: "owner", at: new Date().toISOString() }] },
      };
      proj.context.tasks = [
        {
          id: "T-1",
          title: "Build bronze parser",
          wave: 1,
          status: "pending",
          blocked_by: [],
          seam: "bronze",
          output_paths: ["src/bronze.ts"],
        },
        {
          id: "T-2",
          title: "Build silver rollup",
          wave: 2,
          status: "pending",
          blocked_by: ["T-1"],
          seam: "silver",
          output_paths: ["src/silver.ts"],
        },
      ];
      persistContext(tmp, proj.context);
      Bun.spawnSync(["git", "add", "-A"], { cwd: tmp });
      Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=t@t.local", "commit", "-qm", "seed"], { cwd: tmp });

      const seenDigests = new Map<string, string | undefined>();
      const res = await runFactory({
        rootDir: tmp,
        driverId: "mock",
        autonomous: true,
        enforceStageGatekeepers: false,
        verifyOutputFilesOnDisk: false,
        maxSteps: 10,
        mockHandler: (brief) => {
          seenDigests.set(`${brief.role}:${brief.taskId ?? brief.stage}`, brief.boardDigest);
          return {
            ok: true,
            summary: `Completed ${brief.taskId ?? brief.stage}`,
            durationMs: 2,
          };
        },
      });

      expect(["DONE", "PAUSED_AT_GATE"]).toContain(res.status);
      // Wave 1 had no prior gists; Wave 2 received Wave 1's auto-posted PATCH_SUMMARY
      expect(seenDigests.get("implementer:T-1")).toBeUndefined();
      const wave2Digest = seenDigests.get("implementer:T-2") ?? "";
      expect(wave2Digest).toContain("<untrusted_peer_context_board");
      expect(wave2Digest).toContain("PATCH_SUMMARY");
      expect(wave2Digest).toContain("Build bronze parser");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
