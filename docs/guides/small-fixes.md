# Small Fixes

For a bug or a small change that one or two sentences describe. It skips discovery, requirements, spec and plan: your description is the spec.

```bash
sdd fix "DATA-42: Totals are one cent off for refunds" src/billing/total.ts
```

(Inside this repository, write `bun src/cli.ts fix ...`.) The file is optional and only says where to start looking.

## What happens

1. **One implementer** gets your text and works on a branch of its own (`sdd/data-42`), in a separate folder. Your checkout is not touched. It is asked to write a failing test first and to change nothing else.
2. **Your test command runs** (`test_runner` in `.sdd/tools.yaml`), then the static checks. Without a test command, a person has to approve the merge, also on autopilot. If either fails, the implementer fixes it before anyone pays for a review. Only what the fix added counts: an old `TODO` in the file is not held against it.
3. **Two reviewers** get the change itself. One checks it against your rules, the other against your description. Both also try inputs you did not mention that take the same path through the code. What they find goes back to the implementer, up to two times (`factory.max_fix_cycles`). If a round changes nothing and the same finding comes back, the run stops. After a repair they only check two things: is what they found settled, and did the repair break anything? Whatever else they notice by then does not hold up the fix.
4. **One verifier** runs the result.
5. **It waits for you.** The agents cannot approve their own work. The output lists what reviewers noticed without blocking the fix, as far as it still applies after the last repair, and shows how to see the change (`git diff main...sdd/data-42`) and how to merge it:

```bash
sdd fix --approve DATA-42
```

That is four agent calls when nothing goes wrong: about two minutes and half a dollar for a very small fix with the default models. Each round of review findings adds one implementer and two reviewer calls, roughly 25 cents. A change that touches personal data, a schema migration or something irreversible can also get a fifth, critical reviewer (`governance.doubt_driven`). You see an estimate with a limit and are asked before anything is spent; `--yes` skips the question, not the limit ([Costs and Limits](costs-and-limits.md)).

### With a pull request on GitHub or GitLab

Set `factory.vcs.provider` to `github` or `gitlab` (or pass `--vcs github`). You need `gh` or `glab`, logged in, and a git remote named `origin` (`factory.vcs.remote` changes the name).

- The pull request is opened as soon as the branch has a first commit, and every later commit is pushed to it. Each review and approval is a comment on it.
- `sdd fix --approve DATA-42` merges it **on the server** and then updates your local base branch. If you have commits of your own there, it leaves the branch alone and tells you to `git pull`.
- The server has the last word. If it refuses, for example because of a branch rule, a failed check or a conflict, nothing is merged on your machine either. You see the reason and can approve again once it is settled.
- Someone may also merge it on the server. Run `sdd fix --approve DATA-42` afterwards: it closes the fix and updates your checkout.

GitLab uses the same steps with `glab`, but has only been tested with a stand-in, not with a real server.

## Useful options

| You want to | Do this |
|---|---|
| Continue a fix that stopped | `sdd fix --id DATA-42` |
| See open fixes | `sdd fix` |
| Start from your feature branch instead of the main branch | `--base my-branch` |
| Pick the model or the CLI for this one | `--model opus`, `--driver codex-cli` ([more](drivers-auth-and-budgets.md#3-tool-model-and-effort-per-role)) |
| Leave out the ticket | `sdd fix "Wrong label on the export button"`; the id is made from the text |

## Doing it yourself, or in the session you are in

Type `/sdd-fix` in your coding agent (`$sdd-fix` in Codex), or do the same by hand:

```bash
sdd fix "Totals are one cent off for refunds" --no-run   # opens the record, runs nothing
# ... make the change, with a test ...
sdd fix --done                                           # runs the tests and static checks, closes the record
```

`--done` looks at everything that changed since you opened the record. If you had other uncommitted work, name the files: `sdd fix --done src/total.ts tests/total.test.ts`. There are no reviewer agents on this path, and the record says so; your normal code review is the review.

## When it is not small any more

Above 8 files or 300 changed lines (lock files and snapshots are not counted), a fix always waits for a person to merge it, whatever `autonomy_rung` says. Change the limits here:

```yaml
# .sdd/config.yaml
governance:
  fix_limits:
    max_files: 8
    max_lines: 300
```

## When only a person may let it through

Some files decide whether a change is good. List them, and a change to one of them waits for a person on every rung, also on `full-autopilot`, with `--autonomous` and in the profile `fast`:

```yaml
# .sdd/config.yaml
factory:
  needs_person_paths:
    - "src/billing/**"        # * stays in a folder, ** goes through all of them
    - "infra/"                # a folder with everything in it
    - ".sdd/constitution.md"
```

- **Always, without a list:** a change that deletes a test or an eval, takes a rule out of a constitution, or makes a guard of SDD Forge weaker.
- **A change cannot switch it off.** The list of the commit it started from counts, and changing the list is such a change itself.
- **The approval is for exactly this change.** When something is added afterwards, `sdd` asks again. An approval that was skipped or that the Factory gave itself does not count.
- **There is no way around it in `sdd`:** `sdd pr merge` and the MCP server for pull requests ask for the same approval. Git itself does not, so protect the branch on your server as well.

The tests come from outside of the change too. When it has another `test_runner` in `.sdd/tools.yaml` than the commit it started from, that commit's command runs.

If the wanted behaviour is still open, or a data contract or a public interface changes, use `/sdd-start` or `sdd factory run` instead.

## What is kept

Each fix leaves a short record that is merged with it: `.sdd/initiatives/<id>/` (your description and the state) and `.sdd/audit/<id>.tsv` (who did what).

## Why did my agent refuse to edit code?

In Claude Code, Codex and Antigravity, a [write guard](onboarding-and-inputs.md#the-write-guard) stops edits to `src/`, `tests/`, `scripts/`, `infra/` and build files while an initiative is in its discovery, requirements, spec or plan stage. It does nothing in a repository where no initiative has started (`stage.status: not_started` in `.sdd/context.yaml`). For a small change next to a running initiative, open a fix first: `/sdd-fix`, or `sdd fix "..." --no-run`. If nobody is working on the initiative any more, set its `stage.status` back to `not_started`.

If it says that the checkout is shared, the project asks agents to work in a folder and on a branch of their own: [Working in Parallel](working-in-parallel.md#make-agents-follow-it).
