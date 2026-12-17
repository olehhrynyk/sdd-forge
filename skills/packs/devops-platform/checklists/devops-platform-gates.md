# DevOps & Infrastructure Review Checklist (`devops-platform` Pack)

> Used by Stage 5 (`reviewer_standards`, `adversarial_critic`) and Stage 6 (`sdd-deploy-verify`) for projects enabling the opt-in `devops-platform` Domain Pack.

## 1. Container & Supply-Chain Hygiene
- [ ] Base images use explicit pinned versions or SHA-256 digests (no unpinned `:latest` in production images).
- [ ] Containers drop unnecessary privileges and run as a non-root `USER` (no `privileged: true` without explicit ADR waiver).
- [ ] Multi-stage builds avoid shipping build secrets, SSH keys, or temporary credentials into final image layers.

## 2. CI/CD Workflow Permissions & Isolation
- [ ] GitHub Actions / GitLab CI workflows declare explicit least-privilege `permissions:` (e.g., `contents: read`).
- [ ] Third-party CI actions/images are pinned to immutable commit SHAs or verified release tags.
- [ ] Untrusted PR inputs (e.g., PR titles/branch names) are never interpolated raw into shell `run:` commands.

## 3. Infrastructure-as-Code (IaC), IAM & Network Blast Radius
- [ ] IAM policies scope actions and resources explicitly (no wildcard `*:*` admin grants).
- [ ] Security groups / ingress rules restrict management ports (SSH/DB/admin) — never `0.0.0.0/0` without documented rationale.
- [ ] Destructive state or schema changes document a verified rollback / recovery plan and dry-run plan output.

## 4. Secrets, Health Probes & Observability
- [ ] Zero credentials, tokens, or `.env` files committed in Dockerfiles, compose files, Helm charts, or Terraform vars.
- [ ] Services declare readiness and liveness health checks with bounded timeouts and graceful shutdown handling.
- [ ] Available optional OSS linters (`hadolint`, `actionlint`, `tflint`) and dry-run validators (`docker compose config`, `terraform validate`, `kubectl --dry-run=client`) were executed and logged.
