---
name: sdd-smoke-verify
description: Stage 6 runtime verifier for the Backend API pack. Runs live contract conformance, negative authz checks, readiness probes, and p95 latency SLO assertions against the running service before Gate 6 promotion.
disable-model-invocation: true
---

# SDD Smoke Verify (Backend API Pack — Stage 6 Runtime Verifier)

## Overview

Verifies a running backend service (local container, staging environment, or CI ephemeral deployment) against its approved OpenAPI/gRPC contract, authorization boundaries, and SLO budgets.

## When to Use

- Invoked by `/sdd-verify` (or directly) after Stage 5 review passes and the service is running.
- Re-run when Gate 6 returns `investigate`.

**When NOT to Use:** Before Stage 5 review has approved the implementation.

## Verification Checks

Execute every check against the running service and log commands + observed outputs to `.sdd/audit/<initiative_id>.tsv`:

1. **Health & Readiness**: Verify `/healthz` and `/readyz` return `200 OK` with expected dependency checks.
2. **Contract Conformance**: Validate live request/response payloads and status codes against the approved spec/OpenAPI schema.
3. **Negative Authz Paths**: Verify unauthenticated requests return `401` and cross-tenant/unauthorized requests return `403`.
4. **Idempotency Replay**: Re-send a mutating request with the same `Idempotency-Key` and confirm no duplicate side effects occur.
5. **Latency SLO & Error Budget**: Confirm p95 latency stays within confirmed SLO and zero `5xx` responses occur under smoke traffic.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "Mocked unit tests passed, so the live HTTP server will work." | Unit tests miss middleware ordering, CORS/TLS config, real DB migrations, and serialization drift. Always smoke-verify the live service. |

## Exit Criteria

- [ ] All 5 runtime smoke checks executed and logged to `.sdd/audit/`.
- [ ] Any failure recorded as a `blocking` `runtime` issue in `.sdd/context.yaml#issues`.
- [ ] Zero unresolved `blocking` issues before Gate 6 promotion.
