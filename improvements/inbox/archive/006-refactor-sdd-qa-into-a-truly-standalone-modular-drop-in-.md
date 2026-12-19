---
id: "006"
title: "Refactor sdd-qa into a truly standalone, modular, drop-in Black-Box QA skill bundle usable in any non-SDD repo with co-located adaptation guide"
content_sha256: "8fbcab6289f9ba28ebf9fc2d"
tags: []
captured_at: "2026-12-19T10:49:02.146Z"
status: "pending"
---

# Refactor sdd-qa into a truly standalone, modular, drop-in Black-Box QA skill bundle usable in any non-SDD repo with co-located adaptation guide

# Problem Statement

We just implemented `skills/core/sdd-qa/SKILL.md`, `src/black-box-qa.ts`, `src/qa-findings.ts`, and `scripts/mcp/qa-findings-mcp.ts`. However, inspecting how an external developer would actually adopt this skill on an arbitrary **non-SDD repository** exposes three friction points:
1. **Coupled naming**: Naming it `sdd-qa` signals it requires SDD Forge, when the skill is meant to be copy-pasteable into *any* repository (Python, Go, Node, Java, etc.) without `.sdd/`.
2. **CLI & import coupling**: `skills/core/sdd-qa/SKILL.md` currently instructs agents to invoke `bun run qa detect` / `bun run qa run`, which ONLY exist inside SDD Forge's own `package.json` / `src/cli.ts`. If a user copies the skill folder into another repo, those commands fail immediately.
3. **Modularity & co-located user/adaptation guide**: `SKILL.md` mixes UI, API, Data, and bug-report rules into one flat file and points to `docs/guides/black-box-qa.md` far away from the skill folder, instead of shipping modular progressive-disclosure `references/` playbooks and a co-located `README.md` adaptation guide right inside the skill directory.

# Key Design Questions for the Arena to Evaluate & Decide

1. **Skill Naming**: `black-box-qa` vs. `qa-scout` vs. `qa-verifier` (or similar clear, tool-agnostic name that works naturally across Claude Code, Codex, Antigravity, Cursor, and non-SDD repos).
2. **Directory Placement & Compilation (`skills/standalone/<name>/` vs. `skills/core/<name>/`)**:
   - Should a truly SDD-independent drop-in skill live under `skills/standalone/<name>/` (explicitly signaling zero SDD dependency, opt-in for SDD projects) OR `skills/core/<name>/` (auto-compiled into every SDD project)?
   - Check how `src/loader.ts`, `src/compiler.ts`, `src/adapters/runtimes.ts`, `scripts/validate-sdd.mjs`, and `evals/run-evals.ts` discover, validate, and compile skills — avoid unnecessary framework churn or breaking existing compiler/validator/eval contracts!
3. **Self-Contained Scripts & Single Source of Truth (Zero Duplicate Code vs. Zero `../../src/*` Coupling)**:
   - How do we make copying ONE skill folder into an arbitrary external repo work out of the box (both **with Bun** via bundled zero-import scripts inside `<skill>/scripts/`, AND **without Bun** via pure agent instructions + native tools like `@playwright/mcp`, `schemathesis`, `hurl`, `curl`, `psql`, `duckdb`, warehouse MCPs)?
   - Specifically evaluate **ODCS reconciliation**: should the bundled standalone script have ZERO imports from SDD Forge `src/` (handling SQLite/Postgres/MySQL/DuckDB/MCP + SQL assertions standalone, while SDD Forge's `bun run qa` wrapper composes full `reconcileOdcsContractAgainstSqlite` on top), OR inline a tiny ODCS check inside the standalone script? Watch out for code duplication / drift between `src/black-box-qa.ts` and `<skill>/scripts/`!
4. **Modular Progressive Disclosure & Co-Located Adaptation Guide**:
   - Design the exact modular layout (`SKILL.md`, co-located `README.md` user & adaptation guide, `templates/qa-target.yaml`, `references/{ui,api,data,bug-report}.md`, and self-contained `scripts/`).
   - Ensure `SKILL.md` stays crisp and compact so agents load only the `references/*.md` matching surfaces actually present in the target repo.
   - Verify that copying `<skill-dir>/` into an isolated temp directory outside SDD Forge (with NO `sdd-forge` files present) is mechanically tested in `bun test` (`scripts/qa.ts` and `scripts/qa-findings-mcp.ts` execute cleanly from the copied standalone directory with zero broken imports!).
