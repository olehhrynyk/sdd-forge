---
id: "002"
title: "Self-Evolve Critique, Skill Staleness & Harness-Shedding Mode"
content_sha256: "2a2927ca5812a3818347d97a"
tags: ["evolve", "audit", "staleness", "harness-shedding", "deprecation", "skills"]
captured_at: "2026-12-18T17:58:38.673Z"
status: "pending"
---

# Self-Evolve Critique, Skill Staleness & Harness-Shedding Mode

Problem Statement (User Request):
SDD Forge has `bun run evolve` (Flow 1 `scout` + Flow 2 `from-run`), which today is heavily biased toward ADDING new features or hardening bugs ("DO NOT re-propose already adopted specs").
What if:
1. A skill in `skills/core/`, `skills/packs/`, or `skills/upstream/` becomes outdated, bloated, or contains instructions/CLI flags that newer frontier models no longer need or that actively degrade agent performance?
2. An existing implementation in `src/`, a runtime adapter (`adapters/runtimes/*.yaml`), a pricing/model table (`src/cost-tracker.ts`), or an older adopted `IMP-*` workaround becomes legacy/redundant as AI models and CLI harnesses evolve ("harness shedding" / Bitter Lesson)?
3. How should `evolve` systematically critique current implementations, detect staleness/obsolescence/over-scaffolding, and safely propose `replace`, `simplify`, or `deprecate` changes WITHOUT accidentally weakening hard safety invariants (secret scanning, PII guards, `NO_UNDO` gates, test/eval coverage)?

Goal: Design the cleanest, highest-leverage, zero-dependency solution inside `src/evolve.ts` (and minimal supporting seams) so SDD Forge can both evolve forward (add) AND evolve leaner/fresher (critique, replace, simplify, deprecate legacy skills & approaches) safely.
