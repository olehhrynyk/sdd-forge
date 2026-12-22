---
name: sdd-fix
description: Make one small, well-understood change (a bug fix, a wrong label, a missing check) in this session, with a test and a short record, and without the discovery, spec and plan stages.
disable-model-invocation: true
---

# SDD Fix (Small Change)

## Overview

The short path. One change, one test, one record in `.sdd/initiatives/<id>/`. The person's description is the spec.

## When to Use

- A bug with a known symptom, or a small change that is clear from one or two sentences.
- It should touch a handful of files (`governance.fix_limits` in `.sdd/config.yaml`; default 8 files, 300 lines).

**When NOT to Use:** the wanted behaviour is still open, a data contract or public interface changes, or several parts have to change together. Use `/sdd-start` for those. Also not when the Factory started you (your prompt has a line `Role: ... | Stage: ...`): make the change and report, because the record, the reviews and the approval are not yours.

## Process

1. **Open the record.** If the project's instructions ask for a folder and branch of your own, get them first. Then run `bun src/cli.ts fix "<what the person asked for>" --no-run`. If they named a ticket, start the text with it (`DATA-42: ...`). Until this is done, the write guard may refuse edits.
2. **Reproduce it.** Find the place, then write a test at the existing public interface that fails because of the problem. If no automated test can show it (wording, documentation, configuration), say so and name the check you will run instead.
3. **Make the smallest change that turns the test green.** No refactoring, renaming or reformatting around it. If it turns out not to be small, stop and tell the person what you found.
4. **Close it.** Run `bun src/cli.ts fix --done <the files you changed>`. It runs the test suite and the static checks. Fix what it reports and run it again.
5. **Report** what was wrong, what you changed, and the test that proves it. Committing is up to the person, unless they or the project's instructions ask for it.

To have it done and reviewed by separate agents on its own branch instead, the person can run `bun src/cli.ts fix "<what>"`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "While I am here, I will clean this up too." | Every extra line has to be reviewed. Mention it; do not do it. |
| "The change is obvious, a test is overkill." | The bug got in because no test covered it. Write the one that would have caught it. |
| "I will add the test after the fix." | Then nobody has seen it fail, and it may prove nothing. |

## Exit Criteria

- [ ] A test failed before the change and passes now, or the report says why none was possible.
- [ ] `bun src/cli.ts fix --done` closed the record.
- [ ] Nothing outside the described change was touched.
