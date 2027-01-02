# SDD Forge Documentation

SDD Forge documentation is organized into two tracks:

- **[`framework/`](framework/)** — Architecture, design rationale, adapter contracts, verification pyramid, and concurrency internals.
- **[`guides/`](guides/)** — Actionable, task-oriented playbooks for onboarding, drivers/budgets, integrations, daily operations, multi-PR workflows, AI data products, self-improvement, and customization.

---

## Framework Architecture & Reference (`docs/framework/`)

| Document | What It Covers |
|---|---|
| **[01-reference-analysis.md](framework/01-reference-analysis.md)** | Design rationale and trade-offs comparing upstream SDD & coding-agent patterns |
| **[02-architecture.md](framework/02-architecture.md)** | Philosophy, 5-layer architecture, 7-stage SDD methodology, ADRs, and Harness/Loop/Graph reliability |
| **[03-pluggability-and-adapters.md](framework/03-pluggability-and-adapters.md)** | Formal adapter contracts for Runtimes, Spec Engines, and Domain Packs |
| **[04-evaluations-and-checks.md](framework/04-evaluations-and-checks.md)** | Full 5-Level Verification & Evaluation Pyramid (static checks, tests, 5-tier offline evals, fuzz/garden/retro, opt-in Promptfoo) |
| **[05-concurrency-and-high-throughput-prs.md](framework/05-concurrency-and-high-throughput-prs.md)** | Whole-run initiative worktrees, cross-process slot leases, `429` backpressure, `factory batch`, attestation, `NO_UNDO` merge guard, merge queues & trust calibration |

---

## Practical Guides (`docs/guides/`)

| Guide | What It Covers |
|---|---|
| **[quickstart-demo.md](guides/quickstart-demo.md)** | Copy-paste playbook for offline demos, live Claude/Codex/Antigravity Factory runs, Q&A, `--rung draft`, `inbox`, `fuzz`, `garden`, and `retro` |
| **[small-fixes.md](guides/small-fixes.md)** | `sdd fix`: one small change with a test, two reviews and your approval, or done in your own session |
| **[working-in-parallel.md](guides/working-in-parallel.md)** | A folder and a branch for every agent, run and pipeline: how it works, how to enforce it (`governance.protect_checkout`), and how to get around it |
| **[onboarding-and-inputs.md](guides/onboarding-and-inputs.md)** | Declarative `bun run onboard`, canonical `inputs/` contract, mechanical PII/secret hygiene (`IMP-002`), SHA-256 provenance drift (`IMP-001`), and `.sdd/inputs-manifest.md` |
| **[drivers-auth-and-budgets.md](guides/drivers-auth-and-budgets.md)** | Configuring all 5 drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`, `mock`), cross-vendor `role_drivers`, `factory doctor` & `mcp_policy`, USD/token circuit breakers, silence watchdog, and `context_board` |
| **[costs-and-limits.md](guides/costs-and-limits.md)** | What a run will cost, what it has cost, and how to stop it in time: estimates, limits, `sdd cost`, the Spend tab, `/sdd-cost` |
| **[data-product-adoption.md](guides/data-product-adoption.md)** | Zero-to-production handbook for Data Engineering teams (Prep -> Stage 6 Reconciliation & Day-2 changes) |
| **[data-product-standards.md](guides/data-product-standards.md)** | `odps.yaml` and ODCS contracts: which standards, what is checked, rules of your company, what a change breaks, how to fix a file that no longer passes, and how to update the official schemas |
| **[ai-data-products-and-evals.md](guides/ai-data-products-and-evals.md)** | Building AI/LLM Data Products: `ai-data-product` pack, `quality_checks.ai`, PII-to-LLM blocking, `skills scout`, typed ODCS reconciliation, and opt-in Promptfoo live evals |
| **[enterprise-integrations.md](guides/enterprise-integrations.md)** | Connecting GitHub/GitLab, Jira/Linear/ADO, Snowflake/BigQuery/Postgres, OpenMetadata/DataHub, dbt, Power BI (`.pbip`/TMDL), and Slack/Teams |
| **[day2-changes-and-multi-pr.md](guides/day2-changes-and-multi-pr.md)** | Day-2 multi-PR runbook: sharded `initiative new`, `factory batch`, `factory inbox` triage, provider-native merge queues, and closed-loop trust calibration (`factory outcome`) |
| **[goal-driven-development.md](guides/goal-driven-development.md)** | What waits for you in `sdd goal`: the goal board, approvals of exactly one commit (`--expect-sha`), and recordings of browser checks (`--record-evidence always`) |
| **[troubleshooting-and-operations.md](guides/troubleshooting-and-operations.md)** | Autonomy rungs, `--if-changed` scheduled runs, `factory inbox`, `fuzz`/`garden`/`retro`, `.sdd/audit/` directory anatomy, and troubleshooting playbook |
| **[privacy-and-problem-summaries.md](guides/privacy-and-problem-summaries.md)** | What SDD Forge records and where, that it sends nothing, what is in `sdd factory problems` and what never is, and how maintainers keep what a team told them out of this repository |
| **[black-box-qa.md](guides/black-box-qa.md)** | Standalone repo-agnostic Black-Box QA (`bun run qa`, `/sdd-qa`) across UI, API, and any DB/warehouse (`sqlite`/`postgres`/`mysql`/`duckdb`/`mcp`), 2/2 repro verification, and read-only `qa-findings-mcp.ts` |
| **[data-reconciliation.md](guides/data-reconciliation.md)** | `sdd reconcile`: does the target of a migration or a changed table match its source, which differences are approved, what nobody compared (`inventory`, `lineage`), and what is still true after the next load (`status`, `switchover`) |
| **[self-improvement-arena.md](guides/self-improvement-arena.md)** | Adversarial AI Arena (`bun run evolve`): `evolve inbox`, `sources.yaml`, multi-Advocate panels, Flow 2 post-run self-improvement, subtractive `--critique` mode, and `evolve apply`/`reject` |
| **[developer-customization.md](guides/developer-customization.md)** | Creating Domain Skill Packs, plugging in upstream/community skill repos, code-level extension points, custom checks/evals, and customization golden rules |
| **[production-factory-deployment.md](guides/production-factory-deployment.md)** | Enterprise, VPC, and air-gapped deployment, security boundaries, CI/CD, Kestra/Symphony runners, and governance hardening |

---

## Design Notes (`docs/design/`)

| Document | What It Covers |
|---|---|
| **[cost-estimation-and-control.md](design/cost-estimation-and-control.md)** | Why cost estimates were 35 times too low, and why they are now simulated from measured calls |
| **[goal-driven-development.md](design/goal-driven-development.md)** | Goal & Outcome-Driven Development RFC (v4.1): prerequisite Factory fixes, completion invariants, independent proofs, Tree-SHA proof reuse, and phased rollout |

---

## Related Repo References

- **[Self-Improvement Specs & Adversarial AI Arena](../improvements/README.md)** (`bun run evolve`)
- **[Offline & Live Evaluation Suite](../evals/README.md)** (`bun run evals`)
- **[Self-Hosted Kestra + OpenHands Stack](../infra/kestra-openhands/README.md)**
- **[Declarative Onboarding Starter Example](../data-products/examples/retail-sales-starter/ONBOARDING.md)**
- **[Live Agent Walkthrough](../data-products/commerce/customer-orders/LIVE-AGENT-WALKTHROUGH.md)**
