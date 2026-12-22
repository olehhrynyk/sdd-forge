# End-to-end tests

These run `sdd` with the real Claude Code and Codex on small throwaway repositories. They find what scripted agents cannot: an agent that misreads an instruction, runs a command it should not, or stops because a file is missing.

They cost money and count towards your plan's limits, so they only run when you ask. `bun run test`, `bun run check:all` and CI never start them.

```bash
bun run test:e2e                  # lists the scenarios and what they cost, runs nothing
bun run test:e2e smoke            # one scenario; asks before spending
bun run test:e2e all --yes        # everything, without asking
bun run test:e2e all --scripted   # free: stand-in agents, to check the tests themselves
```

`initiative` is the long one: about 20 minutes and a few dollars, because every phase is reviewed. The others take one to four minutes.

## When to run them

| After a change to | Run |
|---|---|
| Anything large, or before a release | `all` |
| The Factory, agent drivers or worker instructions | `smoke swap` |
| The write guard or hooks | `guard` |
| What reviewers are told, or how a request is recorded | `reviewers` |
| The `sdd-fix` skill | `session` |
| Branches, pull requests or merging | `pull-request` |
| Any stage of a full initiative, or how requirements reach the agents | `initiative` |

## Reading the result

- **passed**: every check held. The checks look at facts (is the merged code right, did the approval stay with a person, are the user's files untouched), not at what the agents wrote.
- **failed**: the folder with the repository, the output and every agent call (`calls.jsonl`) is kept and its path printed. Models vary, so run a failed scenario once more before you look for a bug. If it fails twice, it is one.
- **not run**: an agent is not installed or not logged in, or your plan is used up. That says nothing about SDD Forge.

Each run is saved in `e2e/results/` (not committed) with the commit and the CLI versions.

## Isolation

Repositories, worktrees, Git settings and Factory state live in one temporary folder per scenario, which is removed after a pass (`--keep` keeps it). Your project and your Claude and Codex settings are not changed. The agents do use your logins, and Codex uses the model set in your own configuration.

`pull-request` is the exception, because it needs a real server: it uses one **private** GitHub repository, `<you>/sdd-forge-e2e`. Create it once with `gh repo create <you>/sdd-forge-e2e --private --add-readme`; the test never creates one and refuses a public one. Each run has its own branches and deletes them; the closed pull request stays. Your GitHub login stays with `gh` and is not written anywhere.

## Settings

Copy [`.env.example`](../.env.example) to `.env` at the root of this repository (git ignores it) to use another GitHub repository or to try another model:

| Setting | Default |
|---|---|
| `SDD_E2E_GITHUB_REPO` | `<you>/sdd-forge-e2e` |
| `SDD_E2E_CLAUDE_MODEL` | `sonnet` |
| `SDD_E2E_CODEX_MODEL` | the model in your Codex configuration |

The prices in the list are for the default models. Keys and passwords do not belong in this file: the tests use the logins of `claude`, `codex` and `gh`.

## Adding a scenario

Add a file to `scenarios/` and list it in `run.ts`. Do not name it `*.test.ts`: `bun test` runs every such file in the repository. `tests/e2e-scenarios.test.ts` runs all scenarios with stand-in agents (`lib/agent.ts`), once doing their job and once careless, so add what the stand-ins should do for a new kind of task.

## Not covered: approving the guard in Codex

People approve the write guard once on the `/hooks` screen of Codex. The tests skip that step with `--dangerously-bypass-hook-trust`. Check it by hand when `.codex/hooks.json` changes: onboard an empty repository, start `codex` in it, trust the folder and choose "Review hooks". It should show "SDD write guard".
