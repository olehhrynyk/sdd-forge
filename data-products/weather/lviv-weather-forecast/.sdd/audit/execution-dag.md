# SDD Execution DAG: Lviv Weather History, Forecast & Prediction Data Product

> Generated: `2026-12-16T14:39:02.705Z` | Initiative: `lviv-weather-forecast` (`.sdd/context.yaml`)
> Agents executed: **16/19** | Tasks done: **8/8** (6 waves) | Skills executed/bound: **17/22**

## 1. Visual Execution DAG (Mermaid)

```mermaid
flowchart LR
  classDef executed fill:#14532d,stroke:#22c55e,color:#f0fdf4,stroke-width:2px;
  classDef bound fill:#1e293b,stroke:#64748b,color:#cbd5e1,stroke-dasharray: 4 3;
  classDef pending fill:#451a03,stroke:#f59e0b,color:#fef3c7,stroke-width:1.5px;
  classDef skipped fill:#0f172a,stroke:#475569,color:#94a3b8;

  subgraph SG_AGENTS["Agents & Roles (Resolved Models)"]
    AG_explainer["explainer (sonnet, low)"]:::executed
    AG_interviewer["interviewer (sonnet, low)"]:::executed
    AG_spec_author["spec_author (sonnet, low)"]:::executed
    AG_planner["planner (sonnet, low)"]:::executed
    AG_implementer["implementer (sonnet, low)"]:::executed
    AG_reviewer_standards["reviewer_standards (sonnet, low)"]:::bound
    AG_reviewer_spec["reviewer_spec (sonnet, low)"]:::bound
    AG_adversarial_critic["adversarial_critic (sonnet, low)"]:::bound
    AG_vcs["vcs (sonnet, medium)"]:::executed
    AG_stage_reviewer["stage_reviewer (sonnet, medium)"]:::executed
    AG_autonomous["autonomous (sonnet, medium)"]:::executed
    AG_answerer["answerer (sonnet, medium)"]:::executed
    AG_weather_owner_example_org["weather-owner@example.org (sonnet, medium)"]:::executed
    AG_scripts_reconcile_py["scripts/reconcile.py (sonnet, medium)"]:::executed
    AG_two_axis_review["two-axis-review (sonnet, medium)"]:::executed
    AG_verifier["verifier (sonnet, medium)"]:::executed
    AG_docs["docs (sonnet, medium)"]:::executed
    AG_docs_generator["docs_generator (deterministic, medium)"]:::executed
    AG_vcs_local_git_["vcs[local-git] (deterministic, medium)"]:::executed
  end

  subgraph SG_SKILLS["Skills (Core, Domain Packs & Upstream)"]
    SK_sdd_explainer(["sdd-explainer [core]"]):::executed
    SK_sdd_interviewer(["sdd-interviewer [core]"]):::executed
    SK_grilling(["grilling [upstream:mattpocock]"]):::executed
    SK_sdd_spec(["sdd-spec [core]"]):::executed
    SK_sdd_odps_author(["sdd-odps-author [pack:open-data-product]"]):::bound
    SK_codebase_design(["codebase-design [upstream:mattpocock]"]):::executed
    SK_domain_modeling(["domain-modeling [upstream:mattpocock]"]):::executed
    SK_sdd_planner(["sdd-planner [core]"]):::executed
    SK_sdd_code(["sdd-code [core]"]):::executed
    SK_diagnosing_bugs(["diagnosing-bugs [upstream:mattpocock]"]):::executed
    SK_implement_spec(["implement-spec [upstream:mattpocock]"]):::executed
    SK_tdd(["tdd [upstream:mattpocock]"]):::executed
    SK_deslop(["deslop [upstream:pstack]"]):::executed
    SK_sdd_review(["sdd-review [core]"]):::executed
    SK_code_review(["code-review [upstream:mattpocock]"]):::executed
    SK_interrogate(["interrogate [upstream:pstack]"]):::executed
    SK_security_and_hardening(["security-and-hardening [upstream:addyosmani]"]):::executed
    SK_sdd_verify(["sdd-verify [core]"]):::executed
    SK_sdd_reconcile(["sdd-reconcile [pack:data-engineering]"]):::bound
    SK_sdd_odps_verify(["sdd-odps-verify [pack:open-data-product]"]):::bound
    SK_sdd_scan(["sdd-scan [pack:data-engineering]"]):::bound
    SK_sdd_odps_scan(["sdd-odps-scan [pack:open-data-product]"]):::bound
  end

  subgraph SG_TASKS["Vertical-Slice Task DAG"]
    TK_T_01["T-01 [W1]: pytest harness (conftest fixtures) (done)"]:::executed
    TK_T_02["T-02 [W2]: ingest.fetch_daily + ingest.write_raw (done)"]:::executed
    TK_T_03["T-03 [W2]: forecast.fit_predict (pure) (done)"]:::executed
    TK_T_04["T-04 [W3]: serve.build_marts (done)"]:::executed
    TK_T_05["T-05 [W4]: app.render_dashboard (done)"]:::executed
    TK_T_06["T-06 [W5]: pipeline CLI (done)"]:::executed
    TK_T_07["T-07 [W4]: validate-odps.ts + ODCS-to-SQLite schema comparison (done)"]:::executed
    TK_T_08["T-08 [W6]: scripts/reconcile.py + pipeline run twice (done)"]:::executed
  end

  subgraph SG_GATES["Governance Gates"]
    GT_gate_0_capability_map{"gate_0_capability_map (human: skipped)"}:::skipped
    GT_gate_1_discovery{"gate_1_discovery (human: pending)"}:::pending
    GT_gate_2_requirements{"gate_2_requirements (human: pending)"}:::pending
    GT_gate_3_spec{"gate_3_spec (human: pending)"}:::pending
    GT_gate_4_plan{"gate_4_plan (human: approved)"}:::executed
    GT_gate_5_review{"gate_5_review (human: approved)"}:::executed
    GT_gate_6_promote{"gate_6_promote (human: approved)"}:::executed
  end

  TK_T_01 -->|unblocks| TK_T_02
  TK_T_01 -->|unblocks| TK_T_03
  TK_T_02 -->|unblocks| TK_T_04
  TK_T_03 -->|unblocks| TK_T_04
  TK_T_04 -->|unblocks| TK_T_05
  TK_T_04 -->|unblocks| TK_T_06
  TK_T_05 -->|unblocks| TK_T_06
  TK_T_04 -->|unblocks| TK_T_07
  TK_T_06 -->|unblocks| TK_T_08
  TK_T_07 -->|unblocks| TK_T_08
  AG_explainer -.->|prep| SK_sdd_scan
  AG_explainer -.->|prep| SK_sdd_odps_scan
  AG_explainer -->|discovery| SK_sdd_explainer
  AG_interviewer -->|requirements| SK_sdd_interviewer
  AG_interviewer -->|requirements| SK_grilling
  AG_interviewer -->|gate| GT_gate_2_requirements
  AG_spec_author -->|specification| SK_sdd_spec
  AG_spec_author -.->|specification| SK_sdd_odps_author
  AG_spec_author -->|specification| SK_codebase_design
  AG_spec_author -->|specification| SK_domain_modeling
  AG_spec_author -->|gate| GT_gate_3_spec
  AG_planner -->|planning| SK_sdd_planner
  AG_planner -->|gate| GT_gate_4_plan
  AG_implementer -->|implementation| SK_sdd_code
  AG_implementer -->|implementation| SK_diagnosing_bugs
  AG_implementer -->|implementation| SK_implement_spec
  AG_implementer -->|implementation| SK_tdd
  AG_implementer -->|implementation| SK_deslop
  AG_reviewer_standards -->|validation| SK_sdd_review
  AG_reviewer_standards -->|validation| SK_code_review
  AG_reviewer_standards -->|validation| SK_interrogate
  AG_reviewer_standards -->|validation| SK_security_and_hardening
  AG_reviewer_standards -->|gate| GT_gate_5_review
  AG_reviewer_spec -->|validation| SK_sdd_review
  AG_reviewer_spec -->|validation| SK_code_review
  AG_reviewer_spec -->|validation| SK_interrogate
  AG_reviewer_spec -->|validation| SK_security_and_hardening
  AG_reviewer_spec -->|gate| GT_gate_5_review
  AG_adversarial_critic -->|validation| SK_sdd_review
  AG_adversarial_critic -->|validation| SK_code_review
  AG_adversarial_critic -->|validation| SK_interrogate
  AG_adversarial_critic -->|validation| SK_security_and_hardening
  AG_adversarial_critic -->|gate| GT_gate_5_review
  AG_implementer -->|runtime_verify| SK_sdd_verify
  AG_implementer -.->|runtime_verify| SK_sdd_reconcile
  AG_implementer -.->|runtime_verify| SK_sdd_odps_verify
  AG_implementer -->|gate| GT_gate_6_promote
  GT_gate_4_plan -->|unlocks| TK_T_01
  AG_implementer -.->|executes| TK_T_01
  TK_T_08 -->|axis-A| AG_reviewer_standards
  TK_T_08 -->|axis-B| AG_reviewer_spec
```

## 2. Agents & Resolved Models

| Role | Model | Effort | Status |
|---|---|---|---|
| `explainer` | `sonnet` | `low` | **executed** |
| `interviewer` | `sonnet` | `low` | **executed** |
| `spec_author` | `sonnet` | `low` | **executed** |
| `planner` | `sonnet` | `low` | **executed** |
| `implementer` | `sonnet` | `low` | **executed** |
| `reviewer_standards` | `sonnet` | `low` | **bound** |
| `reviewer_spec` | `sonnet` | `low` | **bound** |
| `adversarial_critic` | `sonnet` | `low` | **bound** |
| `vcs` | `sonnet` | `medium` | **executed** |
| `stage_reviewer` | `sonnet` | `medium` | **executed** |
| `autonomous` | `sonnet` | `medium` | **executed** |
| `answerer` | `sonnet` | `medium` | **executed** |
| `weather-owner@example.org` | `sonnet` | `medium` | **executed** |
| `scripts/reconcile.py` | `sonnet` | `medium` | **executed** |
| `two-axis-review` | `sonnet` | `medium` | **executed** |
| `verifier` | `sonnet` | `medium` | **executed** |
| `docs` | `sonnet` | `medium` | **executed** |
| `docs_generator` | `deterministic` | `medium` | **executed** |
| `vcs[local-git]` | `deterministic` | `medium` | **executed** |

## 3. Vertical-Slice Task DAG

| Wave | Task | Seam | Blocked By | Spec Refs | Status |
|---|---|---|---|---|---|
| Wave 1 | `T-01` — Offline test harness: fixture fetcher, injectable clock, tmp warehouse fixtures | `pytest harness (conftest fixtures)` | — | REQ-18 | **done** |
| Wave 2 | `T-02` — Ingest tracer: fetch_daily + write_raw to idempotent Iceberg table | `ingest.fetch_daily + ingest.write_raw` | `T-01` | REQ-01, REQ-02, REQ-03, REQ-04, REQ-05, REQ-06 | **done** |
| Wave 2 | `T-03` — Forecaster and backtest pure function | `forecast.fit_predict (pure)` | `T-01` | REQ-07, REQ-08 | **done** |
| Wave 3 | `T-04` — Serve tracer: build_marts from Iceberg snapshot to SQLite in one transaction | `serve.build_marts` | `T-02`, `T-03` | REQ-09, REQ-10, REQ-11, REQ-12 | **done** |
| Wave 4 | `T-05` — Read-only dashboard render | `app.render_dashboard` | `T-04` | REQ-13, REQ-14 | **done** |
| Wave 5 | `T-06` — Pipeline CLI end-to-end with --reference-date and --serve | `pipeline CLI` | `T-04`, `T-05` | REQ-11, REQ-15 | **done** |
| Wave 4 | `T-07` — Contracts: ODPS 4.0 v2 manifest and ODCS v3.1 synced to live schema | `validate-odps.ts + ODCS-to-SQLite schema comparison` | `T-04` | REQ-16 | **done** |
| Wave 6 | `T-08` — Reconciliation script with checksum stability and audit row | `scripts/reconcile.py + pipeline run twice` | `T-06`, `T-07` | REQ-17, REQ-19 | **done** |

## 4. Skills Used & Bound (Core, Domain Packs & Pinned Upstream)

| Stage | Skill | Source | Status |
|---|---|---|---|
| `discovery` | `sdd-explainer` | `core` | **executed** |
| `requirements` | `sdd-interviewer` | `core` | **executed** |
| `requirements` | `grilling` | `upstream:mattpocock` | **executed** |
| `specification` | `sdd-spec` | `core` | **executed** |
| `specification` | `sdd-odps-author` | `pack:open-data-product` | **bound** |
| `specification` | `codebase-design` | `upstream:mattpocock` | **executed** |
| `specification` | `domain-modeling` | `upstream:mattpocock` | **executed** |
| `planning` | `sdd-planner` | `core` | **executed** |
| `implementation` | `sdd-code` | `core` | **executed** |
| `implementation` | `diagnosing-bugs` | `upstream:mattpocock` | **executed** |
| `implementation` | `implement-spec` | `upstream:mattpocock` | **executed** |
| `implementation` | `tdd` | `upstream:mattpocock` | **executed** |
| `implementation` | `deslop` | `upstream:pstack` | **executed** |
| `validation` | `sdd-review` | `core` | **executed** |
| `validation` | `code-review` | `upstream:mattpocock` | **executed** |
| `validation` | `interrogate` | `upstream:pstack` | **executed** |
| `validation` | `security-and-hardening` | `upstream:addyosmani` | **executed** |
| `runtime_verify` | `sdd-verify` | `core` | **executed** |
| `runtime_verify` | `sdd-reconcile` | `pack:data-engineering` | **bound** |
| `runtime_verify` | `sdd-odps-verify` | `pack:open-data-product` | **bound** |
| `prep` | `sdd-scan` | `pack:data-engineering` | **bound** |
| `prep` | `sdd-odps-scan` | `pack:open-data-product` | **bound** |

## 5. Governance Gates

| Gate | Mode | Status | Escalation |
|---|---|---|---|
| `gate_0_capability_map` | `human` | **skipped** | — |
| `gate_1_discovery` | `human` | **pending** | — |
| `gate_2_requirements` | `human` | **pending** | — |
| `gate_3_spec` | `human` | **pending** | — |
| `gate_4_plan` | `human` | **approved** | — |
| `gate_5_review` | `human` | **approved** | — |
| `gate_6_promote` | `human` | **approved** | — |
