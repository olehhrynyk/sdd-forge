---
name: sdd-explainer
description: Explore codebase and optional prep scan artifacts to map entities, public seams, risks, domain-pack signals, and open questions into .sdd/context.yaml.
disable-model-invocation: true
---

# SDD Explainer (Stage 0b — Discovery)

## Overview

Builds a grounded, evidence-backed map of the existing system before a single requirement question is asked. Prevents `/sdd-interviewer` from asking questions the codebase or prep scans already answer.

## When to Use

- Immediately after `/sdd-start` (and optional Domain Pack prep such as `/sdd-scan`).
- Entry point for a Tier 3 Full Re-run (`MAJOR` source/architecture change).

**When NOT to Use:** When resuming an approved spec for a Tier 1 Amendment (`PATCH`).

## Process

1. **Load state**: If `stage.status` in `.sdd/context.yaml` is `not_started`, set it to `in_progress`. Read `.sdd/config.yaml`, `.sdd/context.yaml`, `.sdd/glossary.md`, and any `artifacts.scan_results` files.
2. **Explore primary sources**:
   - Read relevant source files, schemas, configs, ADRs, and prior specs.
   - Use only vocabulary from `.sdd/glossary.md` (propose additions for newly discovered domain terms).
3. **Extract structured discovery signals**:
   - **Entities & Boundaries**: Core domain objects, owners, inputs, outputs.
   - **Candidate Seams**: Highest public boundaries where behavior can be tested without reaching into internals.
   - **Risks & Concerns**: Failure modes, breaking changes, security/compliance flags.
   - **Domain Pack Signals**: Execute every `stage_hooks.discovery` rule from enabled packs (e.g., PII candidate columns, grain/primary keys, upstream freshness for `data-engineering`).
4. **Build the Open Questions Design Tree**:
   - Record only questions that *cannot* be resolved by reading code or scans.
   - Attach `depends_on` edges between questions so `/sdd-interviewer` can walk the frontier cleanly.
5. **Persist & Trigger Escalations**:
   - Write findings into `.sdd/context.yaml#discovery`. Each of `entities` is an object with a `name` and, for data, `pii_candidates`: the list of its columns with personal data, or `[]` once you have checked that there are none. Each of `risks` is an object with an `id` and a `description`.
   - Evaluate Domain Pack `gate_escalations` (e.g., if `pii_candidates > 0`, escalate `gate_2_requirements` to `human` with `data_steward`).
   - Run `/sdd-check explainer` before advancing.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I'll ask the user what tables/APIs exist instead of reading the repo." | Never offload codebase discovery onto the human. Read files and scan outputs first; ask only genuine product/design decisions. |
| "Looks straightforward, no open questions needed." | Hidden assumptions become bugs in Stage 4. Surface every ambiguity explicitly in `discovery.open_questions`. |

## Exit Criteria

- [ ] Entities, candidate seams, risks, and open questions written to `.sdd/context.yaml#discovery`.
- [ ] Domain Pack discovery rules evaluated and any gate escalations applied.
- [ ] `/sdd-check explainer` returns `PASS`.
