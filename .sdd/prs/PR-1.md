# PR-1: [DRAFT] IMP-91c3e34: Observer, step 1: check finished agent sessions with three free rules

| Field | Value |
|---|---|
| **Provider** | `local-git` |
| **Status** | `OPEN` |
| **Initiative** | `evolve-imp-91c3e34-observer-measure-first` |
| **Branch** | `sdd/evolve-imp-91c3e34-observer-measure-first` → `main` |
| **Created** | `2026-12-22T21:40:00.198Z` |
| **Updated** | `2026-12-22T21:40:00.237Z` |
| **URL** | .sdd/prs/PR-1.md |

## Diff Summary

```text
README.md                                          |    1 +
 docs/guides/self-improvement-arena.md              |   38 +
 .../adopted/IMP-91c3e34-observer-measure-first.md  |  137 +++
 ...rver-agent-design-that-answers-the-round-1-v.md |    0
 package.json                                       |    1 +
 src/cli-flags.ts                                   |    1 +
 src/cli.ts                                         |    7 +
 src/observe.ts                                     | 1040 ++++++++++++++++++++
 tests/fixtures/observe/background-command.jsonl    |   50 +
 tests/fixtures/observe/blocked-command.jsonl       |   38 +
 tests/fixtures/observe/failed-then-fixed.jsonl     |   77 ++
 tests/fixtures/observe/plain-failure.jsonl         |   36 +
 tests/observe.test.ts                              |  690 +++++++++++++
 13 files changed, 2116 insertions(+)
```

## Approvals

_No gate approvals recorded yet._

## Review & Activity Comments

### C-1 · [INFO] `sdd-factory` (orchestrator / open) — `2026-12-22T21:40:00.198Z`

Opened change PR `PR-1` on branch `sdd/evolve-imp-91c3e34-observer-measure-first` targeting `main`.

### C-2 · [PASS] `evolve` (stage_reviewer / evolve:IMP-91c3e34) — `2026-12-22T21:40:00.237Z`

Arena score 15.6/25. Guardrail check, review and verification passed. A person reviews and merges this.
