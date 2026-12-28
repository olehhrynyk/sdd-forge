# SDD Forge: Rules for Agents in This Repository

`src/`, `skills/`, `adapters/`, `schemas/` and `scripts/` are the framework. `data-products/<domain>/<name>/` are products built with it; each has rules of its own in its `AGENTS.md` and `CLAUDE.md`.

## Your Own Folder and Branch

The main checkout is shared: the person and other agents use it at the same time, and a folder can only have one branch. Reading, research and reviews are fine there. Before you change a file or run a pipeline, get a folder and a branch of your own.

Skip this section when your folder already is a worktree (`git rev-parse --git-dir` then contains `/worktrees/`), and when the Factory or `evolve` started you: they gave you a folder, and `improvements/worker.md` or your prompt says what to do with git.

1. **Make it.** Claude Code: the `EnterWorktree` tool, then `git branch -m <branch>`. Other tools: `git worktree add -b <branch> ~/.sdd/worktrees/<name> main`, and work in that folder.
2. **Name the branch** for what you do. One task, one branch.

   | Work | Branch |
   |---|---|
   | Framework | `feat/<name>` or `fix/<name>` |
   | Data product, in an initiative | `sdd/<initiative id>` |
   | Data product, a small fix by hand | `fix/<name>` |
   | Running a pipeline | `run/...`, made by `bun src/cli.ts pipeline --root data-products/<domain>/<name>` |

3. **Do not mix** framework and product changes on one branch. The files that `compile` writes into the products belong to the framework change that caused them.
4. **Subagents** that only read share your folder. Subagents that write at the same time each need their own (`isolation: "worktree"`). Merge their branches into yours.
5. **Name the product** with `--root`. Do not run `project use`: the active product is a file everyone shares. The framework itself is `--root .`.
6. **Commit on your branch** when the work is done and checked. This is the person's standing request to commit, so do not wait to be asked. Then stop: the person decides what is merged into `main`. Never switch branches, stash or reset in the shared checkout.

A write guard refuses edits in the shared checkout, and a commit hook refuses commits on `main`. Do not work around them; `SDD_ALLOW_MAIN` is for the person.

## Before You Say It Is Done

- `bun run check:all` passes. While working, run single files with `bun test <file>` and check types with `bun run typecheck`. Correct a type error where the type or the data is wrong; do not silence it with `any` or `@ts-ignore`.
- After a change to `skills/`, `adapters/` or `src/adapters/`: `bun src/cli.ts compile --root <product>` for every product, and `bun run guard`.
- The docs in `docs/` describe what you changed. Framework code has no npm dependencies; `devDependencies` are for the type check only.
