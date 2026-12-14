---
name: sdd-docs
description: Generate and audit Architecture Decision Records (.sdd/adr/) and docs/SOLUTION-ARCHITECTURE.md with Components & Technology Stack diagrams, Data Flow diagrams, ODPS/ODCS schemas, and operational runbooks.
disable-model-invocation: true
---

# SDD Docs (Solution Architecture & ADR Generator)

## Overview

Synchronizes confirmed architectural decisions from `.sdd/context.yaml` into MADR-style ADRs (`.sdd/adr/NNNN-*.md` + `.sdd/adr/README.md`) and produces a complete, PII-safe `docs/SOLUTION-ARCHITECTURE.md` backed by real code, schema, contract, and governance metadata.

## When to Use

- **Stage 1 (`requirements` / Gate 2)**: Auto-sync `.sdd/adr/NNNN-*.md` and backfill `decision.adr_ref` immediately when decisions are settled (so Gate 2/3 reviewers and downstream agents cite real ADRs).
- **Stage 2 (`specification` / Gate 3)**: Emit `Draft (As-Designed)` `docs/SOLUTION-ARCHITECTURE.md` before coding starts.
- **Stage 6 (`verify` / `DONE` / `bun run report`)**: Refresh `Final (As-Built & Verified)` `docs/SOLUTION-ARCHITECTURE.md` with real implemented module import edges, live metadata, and audit/cost telemetry.

## Process

1. **Run Deterministic Generator First**:
   - Execute `bun src/cli.ts docs` (or `bun run docs` / `bun run report`) to idempotently sync `.sdd/adr/` and regenerate `docs/SOLUTION-ARCHITECTURE.md` from canonical `.sdd/` artifacts, `.mcp.json`, `odps.yaml`, `contracts/odcs/`, and read-only schema metadata.
2. **Verify Required Architecture Diagrams & Sections**:
   - **Components & Technology Stack Diagram (`flowchart TB`)**: Layered view covering Entry Points/Output Ports, Core Domain Modules (with real import dependencies), Storage & ODPS/ODCS Contracts, and MCP/Governance/Orchestration tooling.
   - **Technology Stack & Integrations Matrix**: Concrete table mapping Layer, Technology, Component/Role, and File/Config evidence.
   - **Data Flow Architecture (`flowchart LR`)**: End-to-end lineage from Read-Only Sources → Preflight & PII Controls → Public Seams → Materialized Sink → Stage 6 Reconciliation.
   - **Data Model & Contracts**: ODPS 4.0 product identity + ODCS v3.1 column schema + live metadata inventory.
   - **ADR Log**: Every confirmed decision linked to `.sdd/adr/NNNN-*.md` without overwriting manually authored ADRs.
   - **Security, Privacy & Operational Runbook**: Constitution invariants, PII candidate metadata, gates, commands, and cost/audit telemetry.
3. **Diagram & Privacy Hygiene**:
   - Quote every Mermaid node label containing parentheses or special characters (`id["Label (Tech)"]`); avoid HTML tags inside Mermaid labels.
   - **Zero raw PII**: Never include raw emails, phone numbers, or secret values in diagrams, ADRs, or docs.

## Exit Criteria

- [ ] `.sdd/adr/README.md` and `.sdd/adr/NNNN-*.md` cover all confirmed decisions with zero duplicate ADRs.
- [ ] `docs/SOLUTION-ARCHITECTURE.md` contains both a valid **Components & Technology Stack** diagram (`flowchart TB`) and a **Data Flow** diagram (`flowchart LR`), plus the Technology Stack table and zero raw PII.
