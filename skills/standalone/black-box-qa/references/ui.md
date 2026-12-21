# UI Black-Box Testing Playbook

Load this reference when the target repository exposes a web UI or static HTML frontend.

## Tool-First Priority (Never Auto-Install Packages)

1. **`@playwright/mcp` (Best for interactive exploratory agent QA)**
   - Use accessibility snapshots (`browser_snapshot`) instead of brittle CSS/XPath selectors or expensive screenshots.
   - Check every critical requirement journey: navigation, empty states, form validation errors, pagination/filtering, responsive layout, and unauthorized redirects.
   - Inspect browser console messages and failed network responses (`>= 400`) on every screen.
2. **Local Playwright CLI (`playwright test` when already installed)**
   - Configured via `surfaces.ui.playwright_spec` in `qa-target.yaml`; requires explicit operator CLI `--allow-external-runners` in `local|disposable` (never enabled from repo config).
   - **Failure trace & video capture (retain-on-failure):** Pass `--record-trace --env local` to run Playwright with `--retries=0 --trace=retain-on-failure`, or `--record-video --env local` to also capture `.webm` video via an isolated temp wrapper config (`video: "retain-on-failure"`). Passing/flaky runs delete pending captures immediately; only `2/2` `verified` findings promote `trace.zip` / `.webm` into `.qa-reports/evidence/` (which auto-writes its own `.gitignore`). Browser pixels are **unredactable** — use synthetic local data only.
   - **Trust boundary:** Playwright runs local spec code directly (the harness exports `QA_BASE_URL`, `QA_ALLOWED_HOSTS`, and `QA_ALLOW_MUTATIONS`, but does **not** network-sandbox Playwright specs). Only pass `--allow-external-runners` for trusted/disposable repos or inside a network-isolated container.
3. **Zero-Dependency HTTP/HTML Smoke Probe (Built into `scripts/qa.js` or `curl` without Bun)**
   - Verifies HTTP `200`, `expect_text`, `forbid_text` (e.g., `Unhandled Runtime Error`, `TypeError:`, stack traces), zero leaked credentials in HTML, and `HEAD 200` on referenced same-origin `<script src>` / `<link href>` static assets.

## High-Signal UI Scenarios to Probe

- Cold load of every primary route (verify HTTP 200, zero broken JS/CSS bundles, zero console exceptions).
- Empty/zero-data state and boundary inputs (very long strings, special characters `<>&"'`, zero/negative numbers).
- Direct deep-link refresh (`F5` on sub-routes) and browser Back/Forward navigation.
- Error payload hygiene: confirm UI never renders raw stack traces, SQL errors, secrets, or raw PII emails/tokens.

## Safety Rules

- Do not submit mutating forms against `staging` or `production` unless explicitly authorized in a disposable environment.
- Re-run every observed UI failure twice (`2/2`) before classifying it as `verified`.
