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
   packs: ["data-engineering", "open-data-product"]   # [] for none
   runtimes: "all"                     # "all" = claude-code, codex, antigravity; or a list, which may also name cursor, copilot, ...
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

> **Existing Repo?** With the [installed CLI](../../README.md#install), run `sdd onboard` inside it. From this repository, pass `--target /path/to/your-repo` instead of `--domain`/`--name`. Your code does not move.

### What Onboarding Works Out for You

In a repository of your own, defaults come from what is there. Every one of them can be changed in `.sdd/config.yaml` or `.sdd/tools.yaml`, or set with a flag.

| Setting | Default |
|---|---|
| **Domain packs** | None. If the repository looks like a data project (`dbt_project.yml`, `odps.yaml`, `dags/`, ...), onboarding says so. Pass `--packs data-engineering,open-data-product`, or switch packs later with `sdd stack --packs <a,b>` (`none` switches them all off). Products created inside this repository get the two data packs. |
| **Test command** | From `package.json` and the lock file, a `Makefile`, `pyproject.toml`, `go.mod`, `Cargo.toml`, Gradle, Maven, `.sln`, `mix.exs` or `Gemfile`. If none fits, it stays empty and onboarding tells you: tests then do **not** run before reviews. |
| **Agent CLIs** | The first installed of Claude Code, Codex and Antigravity does the work, the second one reviews. With only one installed, it does both. |
| **Branch to merge into** | The remote's default branch, or the branch you are on. |

Nothing is blocked after onboarding: the write guard starts working when somebody starts an initiative.

### Which Coding Tools Work

| Tool | Name for `--runtimes` | What it reads | Start a skill with | Write guard | Can run the Factory |
|---|---|---|---|---|---|
| Claude Code | `claude-code` | `CLAUDE.md`, `.claude/`, `.mcp.json` | `/sdd-start` | Yes | Yes |
| OpenAI Codex | `codex` | `AGENTS.md`, `.agents/`, `.codex/hooks.json` | `$sdd-start` | Yes, [once approved](#the-write-guard) | Yes |
| Google Antigravity | `antigravity` | `GEMINI.md`, `.agent/` | `/sdd-start` | Yes | Yes |
| Cursor | `cursor` | `AGENTS.md`, `.agents/skills/`, `.cursor/mcp.json` | `/sdd-start` | No | No |
| GitHub Copilot (CLI, VS Code) | `copilot` | `AGENTS.md`, `.agents/skills/`, `.mcp.json` | `/sdd-start` | No | No |
| Gemini CLI | `gemini-cli` | `AGENTS.md` (set in `.gemini/settings.json`), `.agents/skills/` | Ask it to follow `.agents/skills/sdd-start/SKILL.md` | No | No |
| OpenCode | `opencode` | `AGENTS.md`, `.agents/skills/` | Ask it to follow `.agents/skills/sdd-start/SKILL.md` | No | No |
| Zed | `zed` | `AGENTS.md`, `.agents/skills/` | `/sdd-start` | No | No |
| Kiro CLI 3.7.1+ | `kiro-cli` | `AGENTS.md`, `.agents/skills/`, `.kiro/settings/mcp.json` | `/sdd-start` | No | No |

Example: `sdd onboard --runtimes claude-code,cursor`, or later `sdd stack --runtimes claude-code,cursor`.

- **Without a [write guard](#the-write-guard)**, gates are instructions the agent is asked to follow. `sdd check` in CI and the Factory's own checks still enforce them.
- **"Can run the Factory: No"** means the tool cannot be an unattended worker. People using it can still start Factory runs and `sdd fix`; the work is then done by Claude Code, Codex, Antigravity or OpenHands.
- **MCP servers for OpenCode and Zed** have to be added by hand: copy them from `.mcp.json` into `opencode.json` or Zed's settings.
- Cursor, Copilot and OpenCode also read `.claude/skills/`. Next to Claude Code they may list each skill twice; the copies are the same.

The paths for the last six tools come from each vendor's documentation, checked on 2026-12-22. They have not been tried in the tools themselves.

### The Write Guard

A small script that runs before the agent edits a file. It refuses edits to `src/`, `tests/`, `scripts/`, `infra/` and build files while an initiative is still being planned, edits outside the files of the task being implemented, `.env` and key files, and content that looks like a secret. With `governance.protect_checkout: true` it also refuses every edit in the main checkout, so that agents [work in folders of their own](working-in-parallel.md#make-agents-follow-it).

**Codex needs your approval once.** Codex runs a project's hooks only when you trust the project and have approved the hook. The Codex CLI asks about it at startup; you can also type `/hooks`. One approval in your checkout also covers the worktrees the Factory makes from it. Until then the guard is off, and `codex exec` does not say so. Each person does this on their own machine, and again if the hook's command in `.codex/hooks.json` ever changes.

**Agents cannot approve.** An agent the Factory started is refused when it runs `sdd fix`, `sdd factory run` (or `resume`, `batch`, `answer`) or `sdd pr merge`. If it changes a gate in the state file itself, the Factory puts the gate back and notes it in the audit trail.

**It is a guardrail, not a wall.** It sees the tools' own edit commands (in Codex also patches run through the shell), not every way a shell command can write a file. The Factory checks what its workers really changed, whether or not the guard ran, and `sdd check` in CI does not depend on it either.

### What Happens to Files You Already Have

Add `--dry-run` to see all of this for your repository without writing anything.

| Your file | What onboarding and `compile` do |
|---|---|
| `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `openspec/project.md`, `.specify/constitution.md`, `.kiro/steering/{product,structure,tech}.md` | Your text stays. SDD Forge adds one block between `SDD-FORGE:BEGIN` and `SDD-FORGE:END` and only ever rewrites that block. |
| `.claude/settings.json`, `.mcp.json`, `.codex/hooks.json`, `.agent/hooks.json`, `.cursor/mcp.json`, `.gemini/settings.json`, `.kiro/settings/mcp.json` | Your entries stay. SDD Forge adds its own; if you already have an entry with the same name, yours is kept. |
| A skill with the same name as one of ours (e.g. `.claude/skills/tdd/`), your own plugin manifest, or your own `ONBOARDING.md` | Kept as is. |
| Any other file at a path SDD Forge needs, JSON with comments, or a link that leads outside the repository | Onboarding stops before writing anything and lists the files. Rename them, or pass `--replace-existing` to back them up and replace them (never for links outside the repository). |

Before changing a file you wrote, SDD Forge copies it to `.sdd/backup/<timestamp>/` (git-ignored). If onboarding fails partway, the repository is put back exactly as it was, so you can fix the problem and run it again. Switching tools with `bun run stack` removes only what SDD Forge added.

### Teammates and CI

Commit everything onboarding generated. `.sdd/.gitignore` already leaves out what is only useful on one machine: backups, caches and run logs. It contains no paths from your machine: `.sdd/config.yaml` refers to the framework as `@sdd/...`, which resolves to whichever copy of `sdd` is running, and the skills, checklists and templates agents need are copied into the repository.

Teammates install the CLI with the same command: `bun add -g github:olehhrynyk/sdd-forge`. To keep the generated files in sync in CI, install a pinned version and check:

```yaml
# .github/workflows/sdd.yml
name: sdd
on: [pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun add -g github:olehhrynyk/sdd-forge#<commit>
      - run: sdd compile --check
      - run: sdd check --stage inputs
```

Use the same `<commit>` everywhere, because another version may generate slightly different files.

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

**You do not have to commit first.** The Factory works on a branch of its own, made from the last commit, and brings your uncommitted changes in `inputs/` and `.sdd/tickets/` along: they become part of that change. The project's main initiative (without `--initiative`) also takes along uncommitted specs, contracts and generated files. Uncommitted settings (`.sdd/config.yaml`, `tools.yaml`, `constitution.md`, `truth-map.md`, `glossary.md`, `.sdd/skills/`) also apply to the run, but stay yours to commit. The output says which files it used. A small fix (`sdd fix`) ignores `inputs/`, because its description says it all.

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
