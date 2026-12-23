# API Black-Box Testing Playbook

Load this reference when the target repository exposes HTTP/REST/GraphQL APIs or an OpenAPI/Swagger specification.

## Tool-First Priority (Never Auto-Install Packages)

1. **Built-in Zero-Dep HTTP/OpenAPI Probe (`scripts/qa.js run`)**
   - Calls every `GET` operation in the OpenAPI file and compares the status and the JSON with what the file says. Ids for `/orders/{id}` come from the answer of `/orders`, else from an `example`.
   - Tries an unknown id and values the file forbids (a crash is a bug), and operations with `security` without a login and with a wrong one (an answer is a bug).
   - `surfaces.api.routes` is for what the file cannot say. Per route: `expected_status`, `expect_json_keys` (in every item of a list), `expect_min_items`, `expect_max_items`, `forbid_body_patterns`, `json` (the body), and `auth: false` (without the login). Paths are under `base_url`.
   - **Login:** put it in an environment variable and pass `--auth-env NAME`. It is sent only to `base_url` and never reported. The OpenAPI file says which header; `surfaces.api.auth` (`header`, `scheme`) says it when the file does not.
   - Enforces loopback-only default, **redirect-hop SSRF revalidation**, `GET`/`HEAD`/`OPTIONS` default, request/time/artifact-size budgets, JSON key assertions, `forbid_body_patterns`, and secret-leak scanning.
2. **Schemathesis (when `schemathesis` is installed on `PATH`)**
   - Property-based OpenAPI/GraphQL fuzzer that automatically surfaces `5xx` crashes, schema drift, and boundary validation bugs:
     `schemathesis run openapi.json --url http://127.0.0.1:8000 --method GET --max-examples 10`
3. **Hurl (when `hurl` is installed on `PATH`)**
   - Declarative HTTP scenario suites under `surfaces.api.hurl_dir`: requires operator CLI `--allow-external-runners` in `local|disposable`. `scripts/qa.js` statically blocks non-allowlisted hosts, dynamic URL templates, unauthorized/non-standard HTTP methods, `location` / `location-trusted`, and network/file override options (`connect-to`, `resolve`, `proxy`, `unix-socket`, `output`), and invokes `hurl --test --max-redirs 0`.
4. **No-Bun Fallback (`curl`)**
   - Probe documented endpoints with `curl -sS -i --max-redirs 0` (manually checking `Location` headers so redirects never bounce off loopback).

## High-Signal API Scenarios to Probe

- **Contract & Schema**: documented status codes, required JSON response keys, content-type headers.
- **Boundary & Negative Inputs**: missing required query params, invalid dates/IDs, negative/zero limits, oversized strings — expect clean `4xx`, never `5xx` or stack traces.
- **Auth & Access Walls**: unauthenticated access returns `401`/`403` (never leaks data or stack traces); mutation methods rejected on read-only endpoints (`405`).
- **Response Hygiene**: zero leaked tokens, DSNs, stack traces, or unexpected raw PII fields.

## Safety Rules

- Loopback hosts only by default; non-local hosts require BOTH `allow_hosts` AND CLI `--allow-non-local`.
- Mutating HTTP verbs (`POST`/`PUT`/`PATCH`/`DELETE`) require BOTH operator CLI `--allow-mutations` AND explicit CLI `--env local|disposable` (never honored from repo `qa-target.yaml`); always blocked on `production`.
