---
id: IMP-010
slug: structured-feed-ingestion-etag-cache
title: "Structured Feed Ingestion: `kind: github_releases` and `kind: rss` Sources with ETag Caching"
origin: external-scout
layer: harness
status: adopted
arena_score: 19.9
max_score: 25
advocate_driver: claude-cli
skeptic_driver: codex-cli
created_at: "2026-12-18T10:00:50.660Z"
---

# IMP-010: Structured Feed Ingestion: `kind: github_releases` and `kind: rss` Sources with ETag Caching

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-010` or reject with `bun run evolve reject IMP-010 -- --reason "..."`.

## 1. Problem & Evidence
All five `kind: github` entries in `improvements/sources.yaml` fetch the same static `README.md` on every scout run. This is low-signal: READMEs rarely change, but GitHub release notes and changelog entries contain high-signal, timestamped evidence of new capabilities. Similarly, official AI lab engineering blogs (Anthropic, Simon Willison, etc.) publish via RSS/Atom with structured metadata (title, pubDate, summary) that is far more compact and actionable than raw HTML. There is no caching: every offline guard is an ad-hoc try/catch with no cache fallback, so cold-start and rate-limited runs lose all remote evidence silently.

**Evidence:**
Observed in `src/evolve.ts:483-508`: `gatherExternalEvidence()` fetches only `README.md` for `kind: github`; `kind: url` sources are passed as inert strings (line 511-518) with no fetch attempt. GitHub's public release Atom feed (`https://github.com/{owner}/{repo}/releases.atom`) is unauthenticated, free, and returns structured XML with `<entry>` tags containing title, updated, and summary — parseable with Bun's native DOMParser or simple regex in <30 lines. Hacker News Algolia API (`https://hn.algolia.com/api/v1/search?tags=story&query=...&numericFilters=points>50`) returns JSON with no auth. ETag-based HTTP caching is a standard browser primitive available in Bun's native fetch.

**Sources / References:**
- improvements/inbox/003-external-search-without-xai.md
- improvements/sources.yaml
- src/evolve.ts

## 2. Adversarial AI Arena Scorecard (**19.9 / 25 — PASSED**)
- **Advocate (claude-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is a more proportionate version of the structured-feed idea. The observed code supports it: `nl -ba src/evolve.ts | sed -n '446,532p'` showed GitHub sources always requesting `HEAD/README.md`, URL sources remaining inert, and no cache. Still, ETag revalidation does not avoid network requests on consecutive runs without a TTL, and the claim that XML is safely parseable with DOMParser or under 30 lines of regex is not established. The sanitizer blacklist is too shallow and there is no total evidence budget. Proceed only with fixture-driven Atom/RSS parsing, atomic cache writes, explicit TTL/revalidation semantics, bounded aggregate output, and untrusted-data framing; do not claim prompt-injection prevention.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4/5 | 3.7/5 | **3.8/5** |
| Novelty vs. Codebase | 5/5 | 4.2/5 | **4.5/5** |
| Simplicity / Zero-Dep Fit | 4/5 | 3.2/5 | **3.5/5** |
| Alignment with 7 Pillars | 5/5 | 4.2/5 | **4.5/5** |
| Evidence Strength | 4/5 | 3.4/5 | **3.6/5** |
| **Total** | | | **19.9/25** |

## 3. Architecture & Design
1. Extend `CuratedSourceEntry` in `src/evolve.ts` or `src/types.ts` with `kind: 'github_releases' | 'rss'` and optional `max_items?: number` and `min_points?: number` (for HN). 2. Add a `.sdd/cache/` directory (gitignored) for ETag + body cache. Cache key = sha256 hex of URL (using Bun's `crypto.subtle`). Cache entry = `{ etag: string, body: string, fetchedAt: number }` as JSON. On fetch, send `If-None-Match` header; on 304, return cached body; on 200, store new ETag and body; on network error, return cached body if available (graceful offline). 3. For `kind: github_releases`: fetch `https://github.com/{repo}/releases.atom`, parse `<entry>` tags extracting `<title>`, `<updated>`, `<summary>` or `<content>` (strip HTML tags via simple regex), limit to `max_items ?? 5` entries, truncate each to 600 chars. 4. For `kind: rss`: same parse pattern for standard RSS 2.0 `<item>` elements. 5. For `kind: github`, replace README fetch with the same ETag cache wrapper. 6. All untrusted content sanitized: strip `<`, `>`, `<?claude`, `<system`, instruction-looking prefixes before passing to Advocate prompt.

### Target Files & Seams
- `src/evolve.ts`
- `src/types.ts`
- `improvements/sources.yaml`

## 4. Acceptance Criteria
- [ ] `kind: github_releases` entries in sources.yaml fetch the GitHub releases Atom feed and return up to max_items structured entries with title, date, and summary
- [ ] `kind: rss` entries fetch and parse standard RSS/Atom feeds and return structured excerpts
- [ ] ETag caching under .sdd/cache/ avoids re-fetching unchanged feeds on consecutive scout runs
- [ ] Network errors fall back to cached body; complete offline (--offline flag) skips fetch and returns cached body or empty string
- [ ] Fetched content is sanitized before inclusion in Advocate prompt (no raw HTML, no prompt-injection markers)
- [ ] Existing kind: github README fetch also uses ETag cache
- [ ] bun run check:all and bun run secrets:check pass

## 5. Verification & Test Plan
- Unit tests in tests/evolve.test.ts: mock fetch to return a sample releases.atom payload, assert gatherExternalEvidence() returns structured excerpts with correct item count and truncation
- Test ETag round-trip: first fetch returns 200 with ETag header, second fetch sends If-None-Match and receives 304, assert body comes from cache
- Test graceful degradation: fetch throws network error, assert cached body returned
- Test untrusted-content sanitization: inject a <?claude ... ?> marker into mock feed body, assert it is stripped from excerpt
- Test --offline flag: assert no fetch calls are made and cache is consulted

## 6. Documentation Updates
- Update improvements/README.md with new kind: github_releases and kind: rss source examples
- Add a new entry to improvements/sources.yaml showing github_releases for poteto/noodle and an rss example for simonwillison.net/atom/everything/
- Document .sdd/cache/ in .gitignore and in docs/ developer guide
