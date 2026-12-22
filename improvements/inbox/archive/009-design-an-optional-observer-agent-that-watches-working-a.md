---
id: "009"
title: "Design an optional observer agent that watches working agents and reports only critical problems"
content_sha256: "30bc4967adfb753201cde95b"
tags: ["self-improvement", "observer", "standalone"]
captured_at: "2026-12-22T19:20:13.007Z"
status: "pending"
---

# Design an optional observer agent that watches working agents and reports only critical problems

# Problem & User Requirements

SDD Forge improves itself on demand (`evolve scout`, `evolve from-run`) and after a troubled run (`factory.self_improve`). The user wants a third, optional mode that is active while agents work:

1. An **observer** runs alongside working agents, analyzes their work, and reports suggestions and issues.
2. It reports **only glaring, critical or high-severity** problems. Noise is a failure of the feature.
3. Findings feed an explicit command that analyzes them with the arena/evolve and then designs a fix. The observer never fixes anything itself.
4. It is **configurable**. When the user disables it, it must also stop **in runs that are already going**, without disturbing the working agents.
5. It is **pluggable and standalone**: a team that does not use the Factory can use it with any coding agent they run. Possibly agent + skill.
6. The user accepts that it costs more, but the cost must be bounded and visible.

This is a DESIGN task. Produce a design good enough to implement in slices.

# Verified Facts (check them; the code is the authority)

- **Nothing to observe today.** `ClaudeCliDriver` runs `--output-format json --no-session-persistence` and keeps the final message. `parseCodexEvents` (`src/cost-tracker.ts`) keeps the last message, errors and usage from `codex exec --json` and drops tool events. `AntigravityCliDriver` reads plain text. The installed CLIs can all stream events: `claude` and `agy` via `stream-json`, `codex` via `--json`.
- `runWatchedSubprocess` (`src/factory/watchdog.ts`) buffers output and exposes only activity timestamps (`onActivity`).
- **Blind spot.** `evaluateRunFriction` (`src/evolve.ts`) skips a `DONE` run with fewer than 2 fix cycles as clean. Incidents come from FAIL/BLOCKED timeline entries and gate rejections, so an agent that succeeds badly (for example claims tests pass without running them) is never examined.
- **Existing controls, do not duplicate:** scope guard, test-integrity check, secret/PII scan, silence watchdog, stage and two-axis reviewers, `adversarial_critic` (Stage 5, trigger-based, judges the diff and not the agent's behavior), incident fingerprints with a 2-distinct-runs recurrence gate (`src/factory/incidents.ts`), context board.
- Worker dispatches pass through `wrapDriver` in `src/factory/orchestrator.ts`, a natural single seam.
- **Live disable is not a config edit.** Many settings are read once at run start, and sharded initiatives run in an isolated worktree with its own config copy. Shared state lives in `<git-common-dir>/sdd-state` (`resolveRepoStateDir`); the cooperative pause flag in `src/factory/run-supervisor.ts` is a precedent.
- **Cost is not tracked in evolve.** `src/evolve.ts` ignores the usage that drivers return.
- **The arena only accepts framework problems.** It rejects `scope: "product_bug"`. A standalone team mostly needs fixes to its own `AGENTS.md`, skills, hooks or tests, not to SDD Forge.
- **Hooks in our runtime adapters:** Claude Code (SessionStart, PreToolUse, PostToolUse), Codex (PreToolUse on `apply_patch`), Antigravity (SessionStart, PreToolUse, PostToolUse). Cursor, Copilot, Gemini CLI, Zed, OpenCode and Kiro: none.
- **Packaging precedent:** `skills/standalone/black-box-qa` (IMP-022), bundled by `scripts/build-standalone-qa.ts`.
- **Weak evidence, be honest about it.** The repo holds 8 recorded factory runs: 6 BLOCKED (each with 3 or more fix cycles, about $7.34 in total), 1 PAUSED_AT_GATE, 1 DONE with zero tokens. The existing trigger already covers the 6. Nothing yet shows how often clean runs hide serious problems.

# Starting Hypothesis (challenge it, do not just accept it)

Four layers: (1) a free recorder that writes a redacted event trace; (2) free deterministic rules over that trace, such as the same command failing repeatedly, "tests pass" with no test run, or edits undone and redone; (3) a cheap read-only model that is called only when a rule fires or a worker finishes, reads only new events, and must cite a recorded event for every finding; (4) a findings ledger that an explicit command sends to the arena. Modes `off | rules | full`, default `off`. Packaged as a CLI core plus hooks plus a skill, because a skill alone runs inside the agent being watched and cannot watch it independently.

# Questions the Design Must Answer

1. **Trigger model:** continuous, per checkpoint, per worker, or rule-triggered? Justify by cost and by what each one catches. Is a model needed at all in the first slice?
2. **What it looks for:** a short closed list of finding types. For each: the trace evidence, why existing controls miss it, and whether a rule or a model detects it.
3. **Trace:** event schema, storage location, size cap, retention, redaction before writing, and normalization across Claude, Codex and Antigravity. Which driver changes are needed, and how do final-message and usage parsing stay intact?
4. **Noise control:** severity definition, evidence requirement, cap per run, dedup with existing fingerprints, and how a user dismisses a false positive permanently.
5. **Effect on the running agent:** report only, or may a critical finding pause the run? May feedback reach the worker, and if so how without derailing it?
6. **Live disable:** exact mechanism, how fast it takes effect, what happens to an observer call in progress, and proof that workers are unaffected. Same for standalone sessions.
7. **Cost:** budget cap, how observer spend appears in run totals, and behavior when the cap is reached.
8. **Standalone:** what ships, what works in tools without hooks, where findings go in a repo without `improvements/`, and how findings target `framework` or `project`.
9. **Handoff:** the command that turns findings into an arena run and a fix design, including for project-scoped findings.
10. **Safety:** traces contain untrusted text (prompt injection), secrets and PII. The observer must be read-only and must not observe itself or recurse.
11. **Failure:** an observer crash, timeout or full disk must never fail or slow the observed run.
12. **Proof of value:** how to measure precision and missed problems before the model layer is on by default. State a kill criterion.

# Output Expectations

- Pitch **one complete design** as the primary candidate. You may add **at most one** materially simpler alternative. Do not pitch unrelated improvements.
- In `design`, answer all 12 questions under short headings, include the config block and the event and finding schemas, and split delivery into independently shippable slices with the smallest useful slice first.
- `files_to_touch` must name real existing files or clearly marked new ones.
- `acceptance_criteria` and `test_plan` must be checkable offline with the mock driver and recorded fixtures.
- Zero external npm dependencies. Prefer reusing existing modules over adding new ones.
