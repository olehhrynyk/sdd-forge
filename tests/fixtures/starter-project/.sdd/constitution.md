# Project Constitution

> Canonical engineering guardrails. Compiled by Runtime & Spec Engine adapters into `CLAUDE.md`, `AGENTS.md`, `.specify/constitution.md`, and `.kiro/steering/tech.md`.

## Immutable Principles

1. **Spec Before Code**: No non-trivial implementation starts without an approved specification in `.sdd/specs/` (or synced via the active Spec Engine adapter) and a passed `/sdd-check spec`.
2. **State Lives in `.sdd/context.yaml`**: Never rely on chat memory for confirmed decisions, gate approvals, or task status. Read `.sdd/context.yaml` first and persist updates explicitly.
3. **Public Seams Over Internals**: Design deep modules with narrow public interfaces. Tests verify observable behavior at pre-agreed seams—never private implementation details or tautological assertions.
4. **Vertical Slices Only**: Break work into narrow, end-to-end tracer-bullet tasks with explicit `blocked_by` DAG edges. Avoid horizontal layer-by-layer plans.
5. **Two-Axis Independence**: Code review always separates **Standards conformance** from **Spec fidelity** and never merges or reranks findings across axes.
6. **Evidence Over Confidence**: Any claim that a check passes, a bug is fixed, or an invariant holds must cite the exact command and observed output (logged to `.sdd/audit/`).
7. **Cheapest Valid Change Tier**: Prefer Tier 1 Amendments (`PATCH`) over Partial Re-runs (`MINOR`), and reserve Full Re-runs (`MAJOR`) for upstream schema or architectural shifts.
8. **Human Authority at Gates**: AI proposes; humans decide. Active human gates (per governance profile or domain-pack escalation) are hard stops.
