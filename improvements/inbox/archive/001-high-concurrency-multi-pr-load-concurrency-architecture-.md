---
id: "001"
title: "High-Concurrency Multi-PR Load & Concurrency Architecture for SDD Forge"
content_sha256: "868283856e9dacfcf01dbfd9"
tags: ["concurrency", "multi-pr", "merge-queue", "isolation", "backpressure"]
captured_at: "2026-12-18T15:53:46.840Z"
status: "pending"
---

# High-Concurrency Multi-PR Load & Concurrency Architecture for SDD Forge

Problem Statement (User Request):
What happens when dozens of PRs / initiatives are submitted and processed concurrently against SDD Forge (same repository or across multiple data products)? How should SDD Forge handle high concurrent PR load and concurrency safely, deterministically, and without external npm dependencies in core?

Specific areas the Arena must audit against the current SDD Forge codebase (`src/factory/orchestrator.ts`, `src/factory/worktree.ts`, `src/factory/vcs/index.ts`, `src/adapters/factory-runners.ts`, `src/factory/reliability.ts`, `src/loader.ts`):
1. Workspace & Git Isolation: Currently only Stage 4 task waves use git worktrees; Stages 0-3, 5, 6, `ensureChangePr` (`git checkout -b`), `mergeTaskWorktree` (`git stash` + `git merge` on `rootDir`), and `.sdd/prs/PR-N` numbering share `rootDir`. Dozens of concurrent runs on one repo would corrupt Git HEAD, hit `.git/index.lock`, and collide on files/PR IDs.
2. Concurrency Control, Queueing & Backpressure: How to bound global/per-repo concurrent Factory workers, prevent LLM API rate-limit storms (429s) and CPU/RAM exhaustion, and handle dozens of queued PRs cleanly (local queue/leases vs. Kestra/Symphony runners).
3. Merge Queue / Landing Serialization & Conflict Handling: When dozens of PRs are ready to land concurrently against `main`, how to avoid merge storms, stale CI/review approvals, semantic conflicts, and non-atomic rebase/merge races (e.g., speculative or serialized merge queue, base-SHA revalidation, rebase/conflict routing).
4. Shared State & Append-Only Audit Contention: `.sdd/initiatives/<id>/context.yaml`, `.sdd/audit/factory-runs.tsv`, `.sdd/prs/`, and local SQLite/DuckDB test databases under concurrent runs.

Goal: Find the highest-leverage, cleanest, zero-dependency SDD Forge architecture (or minimal composable set of specs) that solves dozens of concurrent PRs end-to-end without turning SDD Forge into a bloated distributed database.
