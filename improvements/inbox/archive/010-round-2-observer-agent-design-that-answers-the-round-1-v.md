---
id: "010"
title: "Round 2: observer agent design that answers the round 1 vetoes"
content_sha256: "8cd27b3d5d20d5fc30b04e4d"
tags: ["self-improvement", "observer", "standalone"]
captured_at: "2026-12-22T19:31:06.132Z"
status: "pending"
---

# Round 2: observer agent design that answers the round 1 vetoes

# Round 2: Observer Agent Design

Round 1 pitched two designs and both were vetoed (14.8 and 13 of 25). Read the pitches and the Skeptic's reviews in `improvements/arena-runs/arena-external-scout-2026-12-22T19-28-28-356Z.json`. Keep what survived, fix what did not. Do not resubmit the same design with softer wording.

# What the User Wants (decided, not open for debate)

1. An optional observer that analyzes the work of running agents and reports suggestions and issues.
2. Only critical or high-severity problems. Noise is a failure of the feature.
3. Findings feed an explicit command that analyzes them with the arena and then designs a fix. The observer never fixes anything.
4. Configurable. Disabling it also stops it in runs that are already going, without disturbing the working agents.
5. Usable standalone with any coding agent, without the Factory. Possibly agent + skill.
6. **The user knowingly accepts extra model cost, also on healthy runs, when they switch it on.** The free exit for healthy runs in `improvements/README.md` stays the default. An opt-in mode, off by default, does not break it.
7. **Findings about a team's own project are in scope for the observer**, because of point 5. The framework-only rule of the arena must keep protecting `improvements/`, so project findings need their own destination.

The Skeptic sees only the pitch, not this brief. State points 6 and 7 as user decisions in `problem`, and cite this file in `sources`.

# Round 1 Objections = Hard Requirements Now

- **A. Spending cap.** The design accepted $0.60 against a $0.50 cap. Reserve the worst-case price of a call before starting it, and do not start a call that could cross the cap.
- **B. Redact before anything touches disk.** `codex exec --json | tee run.jsonl` stores raw events. No raw event may be written by us, and none may leak through a parse fallback: when Claude `stream-json` parsing fails, today's code falls back to raw stdout as the summary.
- **C. Real isolation of the model.** An empty working directory does not stop `Read` on absolute paths. The observer model needs no tools at all. The installed Claude CLI accepts `--tools ""`. Say what is enforceable for Codex and Antigravity, and exclude a driver that cannot be isolated.
- **D. Incomplete traces must not accuse anyone.** The watchdog keeps only the last 8 Mi characters. Rules that conclude "X never happened" need a trace marked complete.
- **E. Rule precision.** "Tests were run" must mean a matching command that **exited successfully** after the last edit.
- **F. Cancel a call in progress.** A check at the next worker completion does not abort a running model call. Name the mechanism and its maximum delay.
- **G. No proof of value.** Nothing shows that successful runs hide serious problems. A critical hit must not trigger paid analysis automatically before precision is measured on labeled findings.
- **H. Too big.** Six slices before any evidence. The first slice must be small and must produce the evidence that decides whether the rest gets built.
- **I. Wrong claim.** Sandbox fallbacks already count as friction, so not every `DONE` run is skipped. Describe the blind spot precisely (`evaluateRunFriction` in `src/evolve.ts`).

# Facts to Build On (check them; the code is the authority)

- Factory workers keep no transcript (`--no-session-persistence`, `--ephemeral`). Ordinary **interactive** sessions do: Claude Code writes JSONL under `~/.claude/projects/`, Codex under `~/.codex/sessions/`. Rules could therefore be measured on sessions that already exist, for $0 and with no driver change. That needs the user's explicit command, and private content must stay on the machine.
- `codex exec --json` already streams command events with exit codes; `parseCodexEvents` ignores them. `claude` and `agy` support `--output-format stream-json`; we do not use it.
- Dispatches pass through `wrapDriver` in `src/factory/orchestrator.ts`. Shared run state lives in `<git-common-dir>/sdd-state` (`resolveRepoStateDir`); the pause flag in `src/factory/run-supervisor.ts` is the precedent for a live switch.
- Existing controls, do not duplicate: scope guard, test-integrity check, secret/PII scan, silence watchdog, reviewers, `adversarial_critic`, incident fingerprints with the 2-distinct-runs gate, mechanical test gate.
- Hooks exist in our adapters for Claude Code, Codex (`apply_patch` only) and Antigravity. Cursor, Copilot, Gemini CLI, Zed, OpenCode and Kiro have none.
- Packaging precedent: `skills/standalone/black-box-qa` with `scripts/build-standalone-qa.ts`.
- `evolve` picks models through `src/evolve-models.ts` (`latest:<family>`), which the observer can reuse.

# Output

- Pitch **exactly one** design. It may be staged, but only the first slice is a commitment. For every later slice state the measured result that unlocks it and the result that cancels it.
- In `design`, use short headings and cover: first slice, finding types with their exact evidence rule, trace format and redaction, completeness marking, live switch, model step (isolation, reservation, cancellation), standalone use, handoff to the arena for `framework` and `project` findings, failure behavior, config block, and an explicit answer to each of A to I.
- `acceptance_criteria` and `test_plan`: checkable offline with the mock driver and recorded fixtures.
- Zero external npm dependencies. Fewer new files beats more. Score your own pitch honestly.
