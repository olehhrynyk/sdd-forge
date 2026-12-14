---
name: sdd-status
description: Anytime read-only observability report summarizing current SDD stage, governance profile, active adapters/packs, confirmed decisions, ready task frontier, open gates, and recommended next action.
disable-model-invocation: true
---

# SDD Status (Anytime Observability)

## Overview

Provides an instant, token-cheap snapshot of project state directly from `.sdd/config.yaml` and `.sdd/context.yaml`—ideal for resuming a session, onboarding a teammate, or switching agent runtimes mid-initiative.

## When to Use

- Anytime you want to see where an initiative stands or what command to run next.
- After handing off work from one agent runtime (e.g., Claude Code) to another (e.g., Codex).

## Process

1. **Read-only inspection**: Read `.sdd/config.yaml`, `.sdd/context.yaml`, and the tail of `.sdd/audit/<initiative_id>.tsv`. Do **not** modify any files.
2. **Render Concise Status Report**:
   - **Initiative & Stage**: ID, title, `change_tier`, `stage.current` + `stage.status`.
   - **Configuration**: Governance profile (`strict` | `balanced` | `fast`), enabled Domain Packs, active Runtime & Spec Engine adapters.
   - **Confirmed Decisions**: Count + key confirmed topics (linking to `.sdd/context.yaml#decisions`).
   - **Checks & Gates**: Pass/Fail/Pending table for `/sdd-check` and Gates 0, 2–6 (flagging any escalated approvers).
   - **Task DAG Frontier**: Completed / In-Progress / Ready-now / Blocked counts + exact ready task IDs.
   - **Open Issues**: Count by axis (`standards`, `spec`, `doubt`, `runtime`) and severity.
   - **Next Recommended Action**: Single concrete slash command or human gate action needed to advance.

## Exit Criteria

- [ ] Accurate, read-only status summary printed with zero file mutations.
