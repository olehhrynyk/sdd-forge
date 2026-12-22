# Working in Parallel: Folders and Branches

A folder can only have one branch checked out. When two agents share a folder and one switches the branch, the other one's files change under its hands, and their edits end up in the same commit. So everyone who changes something gets a folder and a branch of their own: a [git worktree](https://git-scm.com/docs/git-worktree).

(Inside this repository, write `bun src/cli.ts ...` instead of `sdd ...`.)

## What gets its own folder

| Work | Branch | Who makes it |
|---|---|---|
| `sdd factory run`, `resume`, `batch`, with or without `--initiative` | `sdd/<initiative>` | The Factory |
| `sdd fix "..."` | `sdd/<fix>` | The Factory |
| `sdd pipeline` | `run/<product>-<date>-<time>-<id>` | The command |
| `sdd evolve` | `sdd/evolve-...` | Evolve |
| An agent in a session of its own | `feat/<name>`, `fix/<name>` or `sdd/<initiative>` | The agent, or the app you start it from |

These folders are in `~/.sdd/worktrees/`, not in the system's temporary folder, because a run can wait days for an approval. They are removed when the work is merged. `git worktree list` shows them all.

The Factory stays in the current folder in three cases: `factory.vcs.provider` is `disabled`, `factory.worktree_isolation` is `false`, or that folder already has the initiative's branch.

## Make agents follow it

```yaml
# .sdd/config.yaml, then run `sdd compile`
governance:
  protect_checkout: true
```

It is on for the products in this repository and off everywhere else. It does three things:

1. **Rules.** `CLAUDE.md` and `AGENTS.md` tell agents to make a worktree before they change anything, how to name the branch, and to leave merging to you.
2. **Write guard.** Claude Code, Codex and Antigravity refuse an edit in the main checkout. Reading, ignored files and other repositories are not affected. Commands in a shell can still write there; the guard only sees edits.
3. **Commit check.** `git commit` on `factory.vcs.base_branch` is refused, for you as well. Merging is not, also when you had to resolve conflicts. Install it once per clone, and again after you change the setting: `sdd secrets --install-hook`.

Nothing stops an agent from running `git merge` on the main branch except the rule. If you use a server, protect the branch there too.

**To do it anyway:** `SDD_ALLOW_MAIN=1 git commit ...`. For edits, start the agent with that variable. CI jobs and Claude Code's cloud sessions are not restricted, because they have the checkout for themselves.

**You have changes in the main checkout already?** Take them with you:

```bash
git stash -u
git worktree add -b feat/my-change ~/.sdd/worktrees/my-change
cd ~/.sdd/worktrees/my-change && git stash pop
```

### Starting agents in their own folder

It is easier when the app does it before the agent starts:

- **Claude Code:** `claude --worktree <name>`. For subagents, `isolation: worktree`. With `protect_checkout`, both start from the branch you have checked out (`worktree.baseRef: head`), not from the last version on the server.
- **Codex app:** choose *Worktree* when you start a thread.
- **T3 Code:** set the project's default for new threads to *worktree*. If you merge locally and push later, turn off "start from origin", or agents start from old code.

## Running a pipeline

```bash
sdd pipeline                                  # pipeline_runner in .sdd/tools.yaml
sdd pipeline "bun scripts/backfill.ts 2026"   # any other command
sdd pipeline --from run/orders-20261222-2114-3f0a   # go on from an earlier run
```

Each run starts from the last commit, works in a folder of its own, and keeps what it wrote on its own branch. That also goes for a failed run. Two runs never overwrite each other, and none touches the files you work on.

- The branches are for looking at, not for merging: `git show --stat <branch>`, `git diff <run> <other run>`. They stay until you delete them: `git branch -D <branch>`.
- Uncommitted changes are not part of a run. It tells you which ones it leaves out.
- `.env` files are lent to the run and never committed. When the results contain a secret, nothing is committed; the folder stays, and you see where.
- **Results that git ignores** are only on the branch when you declare them. Otherwise the folder stays, so that nothing is lost:

  ```yaml
  # .sdd/tools.yaml
  pipeline_runner:
    kind: "cli"
    stages: ["runtime_verify"]
    command: "uv run python -m my_pipeline"
    outputs: ["data/"]
  ```

- **`--from` needs results that can move.** The run's folder is a new one each time. Apache Iceberg writes full paths into its catalog, so a run cannot go on from another run's Iceberg tables; start those from the main branch.
- **A real database is not in the folder.** Two runs that write to the same schema still collide. Give each a schema of its own, and only write to production from the main branch.

## When a new folder is missing something

A worktree has only what is in git. If the tests or the pipeline need more, say how to install it:

```yaml
# .sdd/tools.yaml
worktree_setup:
  kind: "cli"
  stages: ["implementation"]
  command: "npm ci"
```

It runs in each new folder that the Factory or `sdd pipeline` makes. If it fails, the run stops before anything is spent. Python projects that use `uv run` do not need it.

## Your uncommitted work

- **The main initiative** (`sdd factory run` without `--initiative`) takes along what the Factory works with: specs, contracts, `inputs/` and generated files. They become part of the change. A **named initiative** takes along `inputs/` and `.sdd/tickets/`, a **small fix** nothing.
- **Settings** such as `.sdd/config.yaml` apply to the run, but committing them is up to you.
- **Everything else** stays where it is and is not part of the run. If a task would write to such a file, the run stops before it pays an agent, because git would refuse the merge.
- **Staged files** are staged again after the merge. A file that is only partly staged stops the merge, because one of its two versions would be lost.
