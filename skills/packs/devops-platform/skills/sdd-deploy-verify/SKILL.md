---
name: sdd-deploy-verify
description: Stage 6 Runtime Verification skill for the DevOps & Platform pack. Runs available optional OSS linters (hadolint, actionlint, tflint) and non-destructive dry-run validators (docker compose config, terraform validate, kubectl --dry-run=client) with evidence logged to .sdd/audit/.
disable-model-invocation: true
---

# SDD Deploy Verify (DevOps & Platform Pack — Stage 6 Verification)

## Overview

Verifies infrastructure, container, and CI/CD artifacts using installed OSS linters and non-destructive dry-run validators before Gate 6 promotion, recording exact command evidence in `.sdd/audit/`.

## When to Use

- During Stage 6 (`runtime_verify`) on any project with the `devops-platform` pack enabled.
- Whenever Dockerfiles, Compose files, CI workflows, or IaC definitions were modified.

**When NOT to Use:** Never execute destructive `apply` or production mutations during Stage 6 verification; stay strictly dry-run/read-only.

## Process

1. **Run Installed Optional OSS Linters**:
   - If `hadolint` is installed and Dockerfiles exist: run `hadolint <Dockerfile>`.
   - If `actionlint` is installed and `.github/workflows/` exists: run `actionlint`.
   - If `tflint` is installed and Terraform files exist: run `tflint`.
   - Record explicitly which optional linters ran vs. were not installed on PATH.
2. **Run Non-Destructive Dry-Run Config Validators**:
   - Run `docker compose config -q` (if compose files & docker are present), `terraform validate` (if initialized), or `kubectl apply --dry-run=client` where applicable.
3. **Run Mechanical Secret Check**:
   - Run `bun run secrets:check` to guarantee zero credentials or keys in staged infra manifests.
4. **Log Evidence**:
   - Append exact commands run and PASS/FAIL outcomes to `.sdd/audit/<initiative>.tsv`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "YAML looks valid by eye; skipping `docker compose config` or `actionlint`." | Subtle YAML indentation, invalid workflow expressions, or missing env vars fail only at deploy time. Always run available dry-run validators. |

## Exit Criteria

- [ ] All installed applicable OSS linters and non-destructive dry-run checks passed.
- [ ] Zero secrets detected and exact verification commands logged in `.sdd/audit/`.
