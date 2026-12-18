---
id: IMP-009
slug: evolve-inbox-capture-and-dedup-cli
title: "Deterministic evolve inbox CLI (add, list, archive) with URL Canonicalization, Deduplication & Secret Scanning"
origin: external-scout
layer: Harness
status: adopted
arena_score: 21.4
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-18T10:00:50.659Z"
---

# IMP-009: Deterministic evolve inbox CLI (add, list, archive) with URL Canonicalization, Deduplication & Secret Scanning

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-009` or reject with `bun run evolve reject IMP-009 -- --reason "..."`.

## 1. Problem & Evidence
`improvements/sources.yaml:3-4` and `improvements/README.md:57,70` prescribe dropping X.com threads, links, and notes into `improvements/inbox/` as the legal, zero-cost way to capture X.com ideas without x.ai/Grok or anti-bot scraping. Yet `src/cli.ts:1138-1301` provides no `evolve inbox` subcommand at all: users must hand-author numbered Markdown files, manually avoid duplicating the same X/blog URL (with `twitter.com` vs `x.com` and `?s=20&t=...` tracking params), and manually delete processed files. Worse, `gatherExternalEvidence()` (`src/evolve.ts:455-466`) blindly re-ingests EVERY file in `improvements/inbox/` on every subsequent `evolve scout` run with no `archived`/`processed` lifecycle and no secret scan on pasted notes.

**Evidence:**
Verified in `src/cli.ts:1138-1301` (`evolve` only handles `list`, `show`, `reject`, `scout`, `from-run`, `apply`), `src/evolve.ts:455-466` (unconditionally reads all files in `improvements/inbox/` with no frontmatter status check), and `src/secret-scanner.ts:69` (`scanContentForSecrets()` already exists and can be reused with zero new dependencies). Directly addresses Design Space item #3 in `improvements/inbox/003-external-search-without-xai.md`.

**Sources / References:**
- improvements/inbox/003-external-search-without-xai.md
- improvements/README.md
- improvements/sources.yaml

## 2. Adversarial AI Arena Scorecard (**21.4 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** `nl -ba src/cli.ts | sed -n '1125,1310p'` showed no `evolve inbox` action, and `nl -ba src/evolve.ts | sed -n '446,532p'` showed every top-level inbox file being reread. Reusing `scanContentForSecrets()` is supported by `src/secret-scanner.ts`. This is a coherent offline framework feature, but its impact is workflow convenience rather than a critical harness failure. Simplify the lifecycle: moving an item into `archive/` already excludes it because the current collector ignores directories, so rewriting frontmatter during archive is redundant. Specify atomic sequence allocation, frontmatter escaping, stdin/file mutual exclusion, and whether URL-only captures contain enough evidence to be useful.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.4/5 | 3.3/5 | **3.7/5** |
| Novelty vs. Codebase | 4.7/5 | 4/5 | **4.3/5** |
| Simplicity / Zero-Dep Fit | 4.8/5 | 4/5 | **4.3/5** |
| Alignment with 7 Pillars | 4.9/5 | 4.5/5 | **4.7/5** |
| Evidence Strength | 4.6/5 | 4.2/5 | **4.4/5** |
| **Total** | | | **21.4/25** |

## 3. Architecture & Design
Add a zero-dep, 100% deterministic `evolve inbox` module (`src/evolve-inbox.ts`) wired into `src/cli.ts` and `src/evolve.ts`:
1. **URL Canonicalization & Content Fingerprinting**:
   - `canonicalizeInboxUrl(rawUrl)`: Validates `http:`/`https:` scheme, normalizes `twitter.com`, `mobile.twitter.com`, and `mobile.x.com` to `x.com`, lowercases hostname, removes tracking query parameters (`utm_*`, `s`, `t`, `ref`, `fbclid`, `igshid`), and strips trailing slashes.
   - Computes deterministic `content_sha256` over normalized body text.
2. **CLI Subcommands (`bun run evolve inbox ...`)**:
   - `add --title "<title>" [--url "<url>"] [--text "<note>" | --file <path> | --stdin] [--tags "harness,evals"]`: Enables 1-command X.com/article capture (e.g., `pbpaste | bun run evolve inbox add --url https://x.com/... --title "..." --stdin`). Before writing, runs `scanContentForSecrets()` (`src/secret-scanner.ts:69`) and blocks any paste containing leaked API keys/tokens/private keys. Checks existing `improvements/inbox/*.md` and `improvements/inbox/archive/*.md` for matching `canonical_url` or `content_sha256` to reject duplicate drops cleanly (returning the existing path). Assigns the next zero-padded sequence filename (`NNN-<slug>.md`) with structured YAML frontmatter (`id`, `title`, `source_url`, `canonical_url`, `content_sha256`, `tags`, `captured_at`, `status: pending`).
   - `list [--all]`: Prints pending (and with `--all`, archived) inbox items with ID, status, title, canonical URL, and tags.
   - `archive <id|slug|filename>`: Sets frontmatter `status: archived` + `archived_at` and moves the file into `improvements/inbox/archive/` so completed/old briefs stop consuming Advocate tokens on future runs.
3. **Lifecycle-Aware `gatherExternalEvidence()` (`src/evolve.ts:455-466`)**:
   - Parse YAML frontmatter on `improvements/inbox/*.md` and skip items with `status: archived` or `status: processed`, while remaining 100% backward-compatible with plain Markdown files lacking frontmatter (treated as `pending`).

### Target Files & Seams
- `src/evolve-inbox.ts`
- `src/evolve.ts`
- `src/cli.ts`
- `tests/evolve-inbox.test.ts`
- `tests/evolve-arena.test.ts`

## 4. Acceptance Criteria
- [ ] `canonicalizeInboxUrl()` normalizes `twitter.com`/`mobile.x.com` to `x.com`, strips tracking query parameters (`s`, `t`, `utm_*`), and rejects non-`http(s)` URLs.
- [ ] `addInboxItem()` supports `--text`, `--file`, and `--stdin`, writes numbered `improvements/inbox/NNN-<slug>.md` with YAML frontmatter, and blocks duplicates matching `canonical_url` or `content_sha256` across both `inbox/` and `inbox/archive/`.
- [ ] `addInboxItem()` runs `scanContentForSecrets()` from `src/secret-scanner.ts` before writing and refuses pastes containing detected secrets without creating a file.
- [ ] `archiveInboxItem()` updates frontmatter to `status: archived` and moves the file to `improvements/inbox/archive/`; `gatherExternalEvidence()` skips archived/processed items while still reading plain frontmatter-less Markdown drops.
- [ ] `bun run evolve inbox add|list|archive` works 100% offline at `$0.00` with zero external npm dependencies.

## 5. Verification & Test Plan
- Unit tests in `tests/evolve-inbox.test.ts` covering URL canonicalization (`twitter.com` -> `x.com`, tracking param stripping, invalid scheme rejection), sequence numbering, duplicate detection by canonical URL and by content hash (including against archived items), secret-scanner rejection on pasted API keys, and `list`/`archive` lifecycle transitions.
- Integration test in `tests/evolve-arena.test.ts` verifying `gatherExternalEvidence()` includes `status: pending` and plain Markdown inbox files while excluding archived/processed items.

## 6. Documentation Updates
- improvements/README.md (document `bun run evolve inbox add|list|archive` and the zero-cost `pbpaste | bun run evolve inbox add` workflow for X.com threads)
- docs/07-developer-customization-guide.md (add `evolve inbox` CLI reference)
