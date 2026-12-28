# Glossary: SDD Forge

| Term | Meaning |
|---|---|
| Framework | `src/`, `skills/`, `adapters/`, `schemas/` and `scripts/` of this repository |
| Data product | A project that was built with the framework, in `data-products/<domain>/<name>/` |
| Factory | Runs agents through the stages of a change, checks their work and asks a person to approve (`src/factory/`) |
| Initiative | One change with its state, its branch and its pull request |
| Small fix | An initiative with one task and without the stages before it (`sdd fix`) |
| Gate | A point where a person, or a rule that a person chose, lets a change go on. `gate_6_promote` is the one before the merge |
| Rung | How much the Factory may do alone: `investigate`, `draft`, `autopilot`, `full-autopilot` |
| Protected change | One that touches `factory.needs_person_paths` or makes a check weaker. It waits for a person on every rung |
| Self-run | The Factory working on the framework itself (`--root .`) |
| Shared checkout | The main folder of the repository, on `main`. People and agents share it and work in worktrees |
| Evolve | Finds and builds improvements of the framework (`improvements/`) |
