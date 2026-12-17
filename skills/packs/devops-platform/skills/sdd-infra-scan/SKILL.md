---
name: sdd-infra-scan
description: Optional Preparation stage for the DevOps & Platform pack. Catalogs Dockerfiles, Compose/K8s manifests, CI workflows, IaC modules, and available optional OSS linters (hadolint, actionlint, tflint) into .sdd/scan-results/infra-surface.yaml before discovery.
disable-model-invocation: true
---

# SDD Infra Scan (DevOps & Platform Pack — Optional Prep)

## Overview

Catalogs existing container definitions, CI/CD workflows, Infrastructure-as-Code modules, and locally installed optional OSS linters into `.sdd/scan-results/infra-surface.yaml` so Discovery operates on verified infrastructure metadata without leaking secrets.

## When to Use

- Before `/sdd-explainer` on repositories deploying containers, CI/CD pipelines, Kubernetes manifests, or Terraform/IaC modules.
- Before a Tier 3 Full Re-run (`MAJOR`) touching deployment topology, IAM, or network boundaries.

**When NOT to Use:** Pure library or local-only analytics projects with no infrastructure or CI/CD surface.

## Process

1. **Discover Infrastructure & CI/CD Surface**:
   - Inventory `Dockerfile*`, `docker-compose*.yml`, `.github/workflows/*`, `.gitlab-ci.yml`, `infra/**`, `terraform/**`, and `k8s/**` / Helm charts.
2. **Probe Optional OSS Linters (Read-Only)**:
   - Check PATH availability of optional tools (`hadolint`, `actionlint`, `tflint`, `docker`, `terraform`, `kubectl`) without failing if absent.
3. **Record Metadata Only (Zero Secrets)**:
   - Summarize image references, workflow triggers, IaC modules, and detected risk surfaces (IAM, ingress, stateful volumes) in `.sdd/scan-results/infra-surface.yaml`.
   - Never capture `.env` files, cloud credentials, or secret values.
4. **Register Scan Artifact**:
   - Add `.sdd/scan-results/infra-surface.yaml` to `.sdd/context.yaml#artifacts.scan_results`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "It is just a small Dockerfile tweak; no need to scan the CI and compose topology." | Small image or port changes frequently break compose wiring, health probes, or CI build stages. Inventory the full infra surface first. |

## Exit Criteria

- [ ] `.sdd/scan-results/infra-surface.yaml` written with zero secret values.
- [ ] Registered in `.sdd/context.yaml#artifacts.scan_results`.
