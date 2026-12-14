# SDD Execution DAG: Customer Orders Daily Mart (Live Agent From-Scratch Demo)

> Generated: `2026-12-11T18:32:28.343Z` | Initiative: `customer-orders-local` (`.sdd/context.yaml`)
> Agents executed: **17/18** | Tasks done: **6/6** (6 waves) | Skills executed/bound: **18/19**

## 1. Visual Execution DAG (Mermaid)

```mermaid
flowchart LR
  classDef executed fill:#14532d,stroke:#22c55e,color:#f0fdf4,stroke-width:2px;
  classDef bound fill:#1e293b,stroke:#64748b,color:#cbd5e1,stroke-dasharray: 4 3;
  classDef pending fill:#451a03,stroke:#f59e0b,color:#fef3c7,stroke-width:1.5px;
  classDef skipped fill:#0f172a,stroke:#475569,color:#94a3b8;

  subgraph SG_AGENTS["Agents & Roles (Resolved Models)"]
    AG_explainer["explainer (sonnet, medium)"]:::executed
    AG_interviewer["interviewer (opus, high)"]:::executed
    AG_spec_author["spec_author (opus, high)"]:::executed
    AG_planner["planner (opus, high)"]:::executed
    AG_implementer["implementer (sonnet, medium)"]:::executed
    AG_reviewer_standards["reviewer_standards (gpt-5.4, high)"]:::executed
    AG_reviewer_spec["reviewer_spec (gpt-5.4, high)"]:::executed
    AG_adversarial_critic["adversarial_critic (opus+sonnet, xhigh)"]:::bound
    AG_vcs["vcs (sonnet, medium)"]:::executed
    AG_stage_reviewer["stage_reviewer (sonnet, medium)"]:::executed
    AG_autonomous["autonomous (sonnet, medium)"]:::executed
    AG_answerer["answerer (sonnet, medium)"]:::executed
    AG_two_axis_review["two-axis-review (sonnet, medium)"]:::executed
    AG_verifier["verifier (gpt-5.4, medium)"]:::executed
    AG_docs["docs (sonnet, medium)"]:::executed
    AG_autonomous_gate["autonomous_gate (deterministic, medium)"]:::executed
    AG_docs_generator["docs_generator (deterministic, medium)"]:::executed
    AG_vcs_local_git_["vcs[local-git] (deterministic, medium)"]:::executed
  end

  subgraph SG_SKILLS["Skills (Core, Domain Packs & Upstream)"]
    SK_sdd_explainer(["sdd-explainer [core]"]):::executed
    SK_sdd_interviewer(["sdd-interviewer [core]"]):::executed
    SK_grilling(["grilling [upstream:mattpocock]"]):::executed
    SK_sdd_spec(["sdd-spec [core]"]):::executed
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
    SK_sdd_scan(["sdd-scan [pack:data-engineering]"]):::executed
  end

  subgraph SG_TASKS["Vertical-Slice Task DAG"]
    TK_T_01["T-01 [W1]: deduplicateCustomers(snapshots, salt) (done)"]:::executed
    TK_T_02["T-02 [W2]: buildCustomerOrdersDaily(db, window, salt) (done)"]:::executed
    TK_T_03["T-03 [W3]: buildCustomerOrdersDaily(db, window, salt) (done)"]:::executed
    TK_T_04["T-04 [W4]: buildCustomerOrdersDaily(db, window, salt) (done)"]:::executed
    TK_T_05["T-05 [W5]: buildCustomerOrdersDaily(db, window, salt) (done)"]:::executed
    TK_T_06["T-06 [W6]: buildCustomerOrdersDaily(db, window, salt) (done)"]:::executed
  end

  subgraph SG_GATES["Governance Gates"]
    GT_gate_0_capability_map{"gate_0_capability_map (human: pending)"}:::pending
    GT_gate_1_discovery{"gate_1_discovery (human: approved)"}:::executed
    GT_gate_2_requirements{"gate_2_requirements (human: approved)"}:::executed
    GT_gate_3_spec{"gate_3_spec (human: approved)"}:::executed
    GT_gate_4_plan{"gate_4_plan (human: approved)"}:::executed
    GT_gate_5_review{"gate_5_review (human: approved)"}:::executed
    GT_gate_6_promote{"gate_6_promote (human: approved)"}:::executed
  end

  TK_T_01 -->|unblocks| TK_T_02
  TK_T_02 -->|unblocks| TK_T_03
  TK_T_03 -->|unblocks| TK_T_04
  TK_T_04 -->|unblocks| TK_T_05
  TK_T_05 -->|unblocks| TK_T_06
  AG_explainer -->|prep| SK_sdd_scan
  AG_explainer -->|discovery| SK_sdd_explainer
  AG_interviewer -->|requirements| SK_sdd_interviewer
  AG_interviewer -->|requirements| SK_grilling
  AG_interviewer -->|gate| GT_gate_2_requirements
  AG_spec_author -->|specification| SK_sdd_spec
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
  AG_implementer -->|gate| GT_gate_6_promote
  GT_gate_4_plan -->|unlocks| TK_T_01
  AG_implementer -.->|executes| TK_T_01
  TK_T_06 -->|axis-A| AG_reviewer_standards
  TK_T_06 -->|axis-B| AG_reviewer_spec
```

## 2. Agents & Resolved Models

| Role | Model | Effort | Status |
|---|---|---|---|
| `explainer` | `sonnet` | `medium` | **executed** |
| `interviewer` | `opus` | `high` | **executed** |
| `spec_author` | `opus` | `high` | **executed** |
| `planner` | `opus` | `high` | **executed** |
| `implementer` | `sonnet` | `medium` | **executed** |
| `reviewer_standards` | `gpt-5.4` | `high` | **executed** |
| `reviewer_spec` | `gpt-5.4` | `high` | **executed** |
| `adversarial_critic` | `opus+sonnet` | `xhigh` | **bound** |
| `vcs` | `sonnet` | `medium` | **executed** |
| `stage_reviewer` | `sonnet` | `medium` | **executed** |
| `autonomous` | `sonnet` | `medium` | **executed** |
| `answerer` | `sonnet` | `medium` | **executed** |
| `two-axis-review` | `sonnet` | `medium` | **executed** |
| `verifier` | `gpt-5.4` | `medium` | **executed** |
| `docs` | `sonnet` | `medium` | **executed** |
| `autonomous_gate` | `deterministic` | `medium` | **executed** |
| `docs_generator` | `deterministic` | `medium` | **executed** |
| `vcs[local-git]` | `deterministic` | `medium` | **executed** |

## 3. Vertical-Slice Task DAG

| Wave | Task | Seam | Blocked By | Spec Refs | Status |
|---|---|---|---|---|---|
| Wave 1 | `T-01` — deduplicateCustomers tracer: hash + Latest Customer Snapshot | `deduplicateCustomers(snapshots, salt)` | — | REQ-03, REQ-07, REQ-08 | **done** |
| Wave 2 | `T-02` — buildCustomerOrdersDaily single-partition mart build | `buildCustomerOrdersDaily(db, window, salt)` | `T-01` | REQ-04, REQ-05, REQ-06, REQ-07, REQ-08, REQ-12 | **done** |
| Wave 3 | `T-03` — Whole-window read-only Preflight aborts | `buildCustomerOrdersDaily(db, window, salt)` | `T-02` | REQ-02, REQ-08 | **done** |
| Wave 4 | `T-04` — Per-date atomic replacement, idempotent re-run, ordered multi-date, rollback | `buildCustomerOrdersDaily(db, window, salt)` | `T-03` | REQ-09, REQ-10, REQ-11 | **done** |
| Wave 5 | `T-05` — CLI adapter with date validation and freshness report | `buildCustomerOrdersDaily(db, window, salt)` | `T-04` | REQ-01, REQ-13 | **done** |
| Wave 6 | `T-06` — Runtime verification: SLA timing and audit evidence | `buildCustomerOrdersDaily(db, window, salt)` | `T-05` | REQ-14, REQ-15 | **done** |

## 4. Skills Used & Bound (Core, Domain Packs & Pinned Upstream)

| Stage | Skill | Source | Status |
|---|---|---|---|
| `discovery` | `sdd-explainer` | `core` | **executed** |
| `requirements` | `sdd-interviewer` | `core` | **executed** |
| `requirements` | `grilling` | `upstream:mattpocock` | **executed** |
| `specification` | `sdd-spec` | `core` | **executed** |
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
| `prep` | `sdd-scan` | `pack:data-engineering` | **executed** |

## 5. Governance Gates

| Gate | Mode | Status | Escalation |
|---|---|---|---|
| `gate_0_capability_map` | `human` | **pending** | — |
| `gate_1_discovery` | `human` | **approved** | — |
| `gate_2_requirements` | `human` | **approved** | — |
| `gate_3_spec` | `human` | **approved** | — |
| `gate_4_plan` | `human` | **approved** | — |
| `gate_5_review` | `human` | **approved** | — |
| `gate_6_promote` | `human` | **approved** | — |
