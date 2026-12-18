# Project Onboarding & `inputs/` Contract Guide

This guide covers how to bootstrap a new Data Product or service into SDD Forge using **declarative onboarding** (`bun run onboard`), how to organize human-supplied requirements and schemas under `inputs/`, and how SDD Forge enforces **mechanical hygiene**, **SHA-256 provenance**, and **pointer-first context injection** at `$0.00`.

> **Worked Example:** Inspect [data-products/examples/retail-sales-starter/](../../data-products/examples/retail-sales-starter/) and its [ONBOARDING.md](../../data-products/examples/retail-sales-starter/ONBOARDING.md) for a complete, freshly onboarded Data Product.

---

## 1. Two Ways to Onboard a Project

### Path A — Declarative Manifest (Recommended for Teams & Repeatability)

1. Generate the self-documented onboarding manifest template:
   ```bash
   bun run onboard -- --init-template inputs/onboard.yaml
   ```
2. Edit `inputs/onboard.yaml` (full reference in [templates/onboard.yaml](../../templates/onboard.yaml)):
   ```yaml
   domain: "finance"
   name: "invoice-reconciliation"
   title: "Invoice Reconciliation Data Product"
   project_type: "data-product"        # data-product | ai-data-product | backend-api | devops-platform
   governance_profile: "strict"        # strict | balanced | fast
   packs: ["data-engineering", "open-data-product"]
   runtimes: "all"                     # "all" or subset of ["claude-code", "codex", "antigravity"]
   spec_engine: "openspec"
   factory:
     mode: "headless"                  # none | in-session | headless | all
     driver: "claude-cli"
     reviewer_driver: "codex-cli"
     autonomy_rung: "draft"
   requirements_file: "./brief.md"     # Imported into inputs/requirements.md
   install_secret_hook: true
   set_active_project: true
   ```
3. Scaffold, seed, and compile in one command:
   ```bash
   bun run onboard -- --from inputs/onboard.yaml --use
   ```
   **What `bun run onboard` creates on disk:** `.sdd/{config.yaml,context.yaml,constitution.md,glossary.md,tools.yaml,inputs-manifest.md}`, `inputs/{onboard.yaml,requirements.md}`, `odps.yaml`, `contracts/odcs/<name>.odcs.yaml`, `ONBOARDING.md`, and compiled projections (`.claude/`, `.agents/`, `.agent/`, `openspec/`, `.mcp.json`).

### Path B — Direct CLI Flags (Zero YAML Needed)

```bash
bun run onboard -- \
  --domain finance \
  --name invoice-reconciliation \
  --title "Invoice Reconciliation Data Product" \
  --packs data-engineering,open-data-product \
  --runtimes all \
  --spec-engine openspec \
  --factory headless \
  --driver claude-cli \
  --reviewer-driver codex-cli \
  --rung draft \
  --requirements ./brief.md \
  --install-hook \
  --use
```

> **Existing Repo?** Pass `--target /path/to/your-repo` instead of `--domain`/`--name` to onboard SDD Forge directly into an existing repository without moving your code.

---

## 2. Canonical `inputs/` Directory Contract

All human-provided source materials belong inside **`inputs/`** (never scattered in the Data Product root). SDD Forge classifies every file under `inputs/` into a deterministic taxonomy:

| Path | Category | Purpose | Injected Into Agent Context? |
|---|---|---|---|
| `inputs/onboard.yaml` | `manifest` | Declarative onboarding configuration (re-runnable) | Metadata + summary pointer |
| `inputs/requirements*.md` | `requirements` | Product brief, acceptance criteria, KPI formulas, SLAs | Pointer + heading summary |
| `inputs/docs/` | `docs` | Architecture notes, domain rules, compliance/SLA policies | Pointer + heading summary |
| `inputs/schemas/` | `schemas` | DDL `.sql`, JSON Schema, Avro, Protobuf, OpenAPI, ODCS drafts | Pointer + schema summary |
| `inputs/samples/` | `samples` | **Synthetic** fixture rows (CSV/JSON/JSONL) — **zero real PII** | Pointer only (zero raw row values emitted!) |
| `inputs/evals/` | `evals` | Golden Q&A / expected metric assertions for offline or LLM evals | Pointer only (zero raw values emitted!) |
| `inputs/sources.yaml` | `sources` | Reference inventory of upstream table FQNs & reference repos (for `/sdd-scan` & agents; live MCP connections stay in `.sdd/tools.yaml`) | Pointer + env-only credential guard |

---

## 3. Pointer-First Manifest (`.sdd/inputs-manifest.md`)

When `bun run compile` runs on a project with files under `inputs/`, SDD Forge deterministically generates **`.sdd/inputs-manifest.md`** and injects a single pointer to it into `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, and Factory `WorkerBrief` pointers.

Why pointer-first?
- **Zero prompt bloat:** Agents read the compact inventory (file paths, categories, byte sizes, SHA-256 digests, and Markdown headings) and open only the specific input file their stage needs.
- **Zero sample/eval leakage:** Raw sample rows (`inputs/samples/`) and eval answers (`inputs/evals/`) are **never** copied into `.sdd/inputs-manifest.md` or compiled instruction files.
- **Symlink containment:** Symlinks escaping the Data Product root are rejected deterministically.

---

## 4. Mechanical `inputs/` Hygiene Gatekeeper (`IMP-002`)

Before Discovery (`Stage 0`) spends a single LLM token — and on every `git commit` when the pre-commit hook is installed — SDD Forge runs the deterministic **`inputs/` hygiene gatekeeper** (`bun src/cli.ts check --stage inputs`):

1. **Secrets & inline DSNs:** Scans `inputs/` via tool-first **`gitleaks --no-git --redact`** (when installed on PATH) plus SDD Forge's zero-dependency secret scanner (`src/secret-scanner.ts`). Blocks API keys, private keys, and DB connection strings with embedded passwords.
2. **Raw PII in `inputs/samples/` and `inputs/evals/`:** Blocks real email addresses, SSNs, credit cards, and phone numbers in sample/eval fixtures unless explicitly allowlisted for synthetic redaction tests.
3. **Oversized files & raw binary blobs:** Rejects files exceeding configured byte caps (default 1 MB; smaller defaults for `samples/` and `evals/`) and blocked binary/archive extensions (`.parquet`, `.zip`, `.tar`, `.xlsx`, `.pbix`, `.db`, `.sqlite`, etc.).

Configure thresholds under `governance.inputs_hygiene` in `.sdd/config.yaml`:

```yaml
governance:
  inputs_hygiene:
    enabled: true
    max_file_bytes: 1048576          # 1 MB default cap
    category_max_bytes:
      samples: 262144                # 256 KB for synthetic samples
      evals: 524288                  # 512 KB for eval fixtures
    pii_mode: "error"                # error (blocking) | warn
    allow_pii_paths:
      - "inputs/samples/synthetic-redaction-fixture.json"
```

Verify hygiene anytime at `$0.00`:

```bash
bun src/cli.ts check --stage inputs
bun run secrets:check
```

---

## 5. SHA-256 Input Provenance & Drift Invalidation (`IMP-001`)

SDD Forge computes a **full-content SHA-256** digest for every file under `inputs/` (detecting even equal-size single-character edits past 4 KB) and records `inputs_sha` + `inputs_files` in `.sdd/context.yaml`:

- **Wakes up `--if-changed` immediately:** Editing `inputs/requirements-brief.md` or adding a schema in `inputs/schemas/` changes the workspace fingerprint so scheduled runs trigger cleanly.
- **Automatic gate invalidation on drift:** On startup reconciliation, if `inputs/` changed after `gate_1_discovery`, `gate_2_requirements`, or `gate_3_spec` was approved, SDD Forge automatically marks the affected upstream gates `STALE` with an explicit `invalidated_reason` (while preserving already-green unaffected tasks) so specs can never silently diverge from updated business requirements.
- **Audit traceability:** Box 2 of every generated **4-box Human Approval Evidence Package** (`.sdd/audit/approval-package-<gate>.md`) cites the exact `inputs/` file SHAs verified for that gate.

---

## 6. Post-Onboard Checklist

```bash
# 1. Confirm active project points to your new Data Product
bun run project list

# 2. Validate inputs/ hygiene ($0.00)
bun src/cli.ts check --stage inputs

# 3. Verify compiled runtime/spec projections are drift-free
bun run compile:check

# 4. Run zero-cost CLI driver & MCP preflight before live Factory execution
bun run factory doctor

# 5. Start either Pure SDD (open in Claude Code / Codex / Antigravity and run /sdd-start)
#    OR Headless Factory:
bun run factory run -- --driver claude-cli --reviewer-driver codex-cli --rung draft
```

---

### Related Guides

- **[Quickstart & Demo Playbook](quickstart-demo.md)** — Try the offline & live demos in 2 minutes.
- **[Data Product Adoption Guide](data-product-adoption.md)** — Full Stage 0 -> Stage 6 workflow for Data Engineering teams.
- **[Drivers, Auth & Budgets](drivers-auth-and-budgets.md)** — Configure live drivers, cross-vendor reviews, and cost/timeout ceilings.
