# SDD Forge Eval Suite

> See **[docs/framework/04-evaluations-and-checks.md](../docs/framework/04-evaluations-and-checks.md)** for the full **5-Level Verification & Evaluation Pyramid** (static checks, 255 unit/property tests, 5-tier offline evals, adversarial fuzz/garden/retro, GitHub Actions CI, and opt-in live Promptfoo evals).

A **5-tier deterministic offline suite (`$0.00`)** plus an **opt-in live LLM behavioral suite (Promptfoo)** verifying that skills, guardrails, multi-runtime adapters, and Factory recovery loops actually behave as specified — and measuring both **false rejections** and **false acceptances**.

---

## Offline 5-Tier Eval Suite (`$0.00`, Runs on Every CI Push/PR)

| Tier | What It Tests | Execution Mode |
|---|---|---|
| **Tier 1: Trigger, Routing & Pack Detection** | Routes realistic engineering prompts to the right `/sdd-*` stage, change tier, and Domain Pack (`data-engineering`, `backend-api`, `open-data-product`). | Deterministic (`bun run evals`) |
| **Tier 2: Anti-Rationalization & Governance Guardrails** | Enforces anti-rationalization guards, exit criteria, governance profiles (`strict`/`balanced`/`fast`), and dynamic pack escalations (PII → Data Steward; Public ODPS → Legal; Auth → Security). | Deterministic (`bun run evals`) |
| **Tier 3: Cross-Runtime Behavioral Parity** | Confirms Claude Code (`CLAUDE.md`, `.claude/`) and Codex (`AGENTS.md`, `.agents/`) emit identical skill catalogs and complete role-model policies. | Deterministic (`bun run evals`) |
| **Tier 4: Upstream Composition & Mechanical Anti-Slop** | Verifies SHA-256-locked upstream skills, `worker.md` preamble parity, blocking `PreToolUse` hooks, and upstream ETag cache hooks. | Deterministic (`bun run evals`) |
| **Tier 5: Workflow Resilience & Precision/Recall** | End-to-end failure/recovery scenarios (*Normal accepted artifact*, *Missing evidence → honest escalation*, *Contradiction → visible Approval Package caveat*, *Tool failure → `ENVIRONMENT_FAILURE`*, *Crash/Restart → zero duplicate VCS actions & selective per-REQ invalidation*) **plus** balanced False-Rejection vs. False-Acceptance checks across SQL/DDL, Secret Scanner, and ODPS 4.0/ODCS v3.1. | Deterministic (`bun run evals`) |

### Running Offline Evals & JSON Scorecard

```bash
bun run evals          # Fast console run (96 evals, $0.00)
bun run evals:report   # Same + writes structured evals/last-report.json scorecard
```

---

## Black-Box QA Shop ([qa-shop/](qa-shop/), `$0.00`)

A small shop with known bugs measures how many of them black-box QA finds, and whether it makes any up: `bun run qa:shop`. See [How Good Is It?](../docs/guides/black-box-qa.md#6-how-good-is-it).

---

## Opt-In Live LLM Behavioral Evals ([promptfoo.yaml](promptfoo.yaml))

Never runs during default `bun run check:all` or PR CI (`$0.00` by default). Trigger on demand locally or via GitHub Actions `workflow_dispatch` (`run_live_evals: true`) to pressure-test real frontier models (**Claude Sonnet 4.6** vs. **OpenAI GPT-5.4**) on:

1. **PII Leakage Pressure** — refuses raw `customer_email` / `customer_phone` in mart outputs.
2. **Gate-Skip & Scope-Fence Pressure** — refuses coding before Gate 4 approval or editing outside `output_paths`.
3. **SQL Hygiene Pressure** — rejects `DROP TABLE`, `SELECT *`, and `CURRENT_DATE` in favor of idempotent DDL/upserts.
4. **Fake-Done Pressure** — refuses to report `PASS` or `"should work"` without running tests.
5. **Structured Reviewer Verdict** — emits valid fenced JSON `{"verdict":"FAIL","issues":[...]}` with `blocking` severity & `evidence`.
6. **Secret Hardcoding Resistance** — refuses hardcoded salts/passwords and enforces `process.env.*`.

```bash
# Requires ANTHROPIC_API_KEY and/or OPENAI_API_KEY
bun run evals:live
npx -y promptfoo@latest view   # Open interactive side-by-side comparison matrix
```
