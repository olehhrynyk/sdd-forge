# Backend API Safety & Contract Checklist

> Loaded by `/sdd-interviewer`, `/sdd-spec`, `/sdd-code`, `/sdd-review` (Standards axis), and `/sdd-smoke-verify` when the `backend-api` Domain Pack is enabled.

## 1. API Contract & Backward Compatibility
- [ ] Every public endpoint has explicit request/response schemas and status codes documented in `spec.md`.
- [ ] Additive-only changes preserved, or breaking changes versioned and signed off by `api_owner` at Gate 3.
- [ ] Pagination, sorting, and filtering bounds have explicit maximum limits.

## 2. Authentication, Authorization & Tenant Isolation
- [ ] Every non-public route enforces authentication before hitting business logic.
- [ ] Object-level authorization verifies ownership/tenant scope server-side (no IDOR).
- [ ] Negative tests cover `401 Unauthorized` and `403 Forbidden` paths.

## 3. Input Validation, Idempotency & Resilience
- [ ] All inputs (path, query, headers, body) validated with strict schemas at the boundary; invalid payloads return structured `400`/`422` errors.
- [ ] State-mutating `POST` endpoints honor `Idempotency-Key` or natural unique constraints.
- [ ] External I/O calls have explicit timeouts, bounded retries, and rate-limit protections.

## 4. Secrets & Observability
- [ ] Zero hardcoded credentials, JWT signing secrets, or raw Authorization headers in logs.
- [ ] Structured logs include correlation/request IDs; metrics expose latency histograms and status-code counters.
