# Domain Pack Contract

A **Domain Pack** extends the domain-agnostic SDD core with specialized discovery scanners, interview branches, compliance gate escalations, code safety rules, review checklists, and runtime verifiers.

## Directory Layout

```text
skills/packs/<pack-id>/
├── pack.yaml                # Manifest declaring hooks, escalations, and required sections
├── skills/                  # Portable SKILL.md files (e.g., prep scanner & runtime verifier)
│   └── <skill-name>/SKILL.md
└── checklists/              # Reference checklists loaded on-demand by /sdd-interviewer, /sdd-code, /sdd-review
    └── <checklist>.md
```

## Required `pack.yaml` Fields

1. `id` & `version`: Unique kebab-case pack identifier and semver version.
2. `applies_to`: Project archetypes or file markers used by `/sdd-start` for auto-detection (e.g., `dbt_project.yml`, `*.sql`, `airflow/`, `spark/`).
3. `stage_hooks`:
   - `prep`: Optional prep skill (e.g., `/sdd-scan`).
   - `discovery`: Extra signals `/sdd-explainer` must record in `.sdd/context.yaml#discovery`.
   - `requirements`: Mandatory topics appended to `/sdd-interviewer`'s design tree.
   - `specification`: Required sections validated by `/sdd-check spec`.
   - `implementation`: Mandatory safety rules injected into `/sdd-code`.
   - `validation`: Checklists loaded by `/sdd-review` (Standards axis).
   - `runtime_verify`: Concrete verifier skill invoked by `/sdd-verify` (e.g., `/sdd-reconcile`).
4. `gate_escalations`: Declarative rules that promote a gate from `auto` to `human` and append domain approver roles (e.g., `data_steward` when PII candidates exist).
5. `required_capabilities`: Abstract tool IDs expected in `.sdd/tools.yaml` (e.g., `db_inspector`, `pipeline_runner`).
