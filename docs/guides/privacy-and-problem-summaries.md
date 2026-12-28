# Privacy and Problem Summaries

What SDD Forge writes down about your runs, where it is, and what is in the summary that you can pass on. For a team that wants to ask its company before it starts, and for whoever maintains SDD Forge and gets such a summary.

## In short

- **SDD Forge sends us nothing.** There is no telemetry, no crash report and no `sdd feedback`. It has no address to send anything to.
- **What it records stays on your computer,** and Git ignores the records of runs and failures.
- **You decide what you tell us.** `sdd factory problems` prints a short text without names, data and code. You read it, and pass it on in the way your company allows.

## What is recorded, and where

| What | Where | In Git? |
|---|---|---|
| What went wrong in a run: code, stage, version and a short text. Secrets are removed, but the text can name files and tables | `.sdd/audit/incidents.jsonl` | No |
| Every run with its status, steps, tokens and cost | `.sdd/audit/factory-runs.tsv`, `factory-timeline*.json`, `last-run-fingerprint*.txt` | No |
| Merges, and whether they were undone | `.sdd/audit/trust-outcomes.jsonl` | No |
| Costs per call, output of tests and tools, locks | `sdd-state/` in the Git directory | No |
| Caches and the code graph | `.sdd/cache/`, `.sdd/graph/` | No |
| What is shared by all your projects: slots for agents, cool-downs | `~/.sdd/` | No |
| Requirements, specs, approvals with the name of who approved, the audit trail of an initiative, local pull requests | the rest of `.sdd/` | **Yes**, it is the record of your change, for your team |

`sdd onboard` writes the list for Git to `.sdd/.gitignore`. Remove a line there to share a file with your team after all.

## What does open a connection

SDD Forge is a program on your computer that starts other programs. None of these connections is to us, and each is there because you chose it:

- **Your coding agents** (Claude Code, Codex, Antigravity, OpenHands) send your code and prompts to their vendor, exactly as when you use them yourself. Your contract with the vendor covers that, not this page.
- **Git, `gh` and `glab`** push branches when `factory.vcs.provider` is `github` or `gitlab`. With `local-git`, nothing leaves the computer.
- **Commands you start for that purpose** get skills, feeds or updates: `sdd skills scout`, `sdd upstream sync`, `sdd evolve scout`. MCP servers and the tests of your project connect to what they are made for.

## What is in a problem summary

`sdd factory problems` prints it. The Problems tab of `sdd factory ui` shows the same text with a button to copy it. This is everything that can be in there:

| In it | For example |
|---|---|
| Codes from [a fixed list](../../src/factory/problems.ts), in how many runs, in which stage, and how many in the time before | `5 tests-failed in implementation 4, validation 1` |
| Counts of runs, merges and undone merges | `14 runs, 9 merges (8 still there, 1 undone)` |
| The version of SDD Forge | `0.1.0 (bc4419e)` |
| Tools and models that SDD Forge knows by name, and the effort. Your own are "a model of your own" | `claude-cli, sonnet, low effort` |
| Settings that are a number, yes or no, or a choice from a list | `factory.max_fix_cycles 5` |
| Domain packs of ours, and how many of your own | `data-engineering, 1 of your own` |
| How many contracts, tables, columns and quality rules, and the version of the standard | `3 contracts, ODCS v3.1.0` |

**Never in it:** secrets, data, code, commands, paths, texts of messages, and names of people, companies, projects, products, branches, files, tables or columns. That also goes for every setting that is written freely, such as `factory.needs_person_paths`. The [schema of the settings](../../schemas/config.schema.json) decides that, not a list that somebody has to keep up to date: what is free text there is left out, also when it is new.

A page made with `sdd factory ui --export` shows more: names of projects and initiatives, stages and costs. It leaves out the short texts of the problems. Look at it before you give it to somebody.

## Passing it on

1. Run `sdd factory problems`, or `sdd factory problems --days 90` for a longer time.
2. **Read it.** It is short enough. When something in it should not be told, take it out.
3. Say what annoyed you most. That is often in no code at all: a question that came too late, a repair that went in circles, something you had to look up.
4. Pass both on in the way your company allows: aloud, in a call, or as a copied text. Do not send `.sdd/audit/incidents.jsonl`. That file is for yourself.

What helps comes back with an update. The next summary shows whether it did.

## For maintainers: from a summary to a fix

This repository is public, and the team that told you something is not. So its note never gets into Git:

```bash
bun run evolve -- inbox add --private --title "Repairs go in circles" --file ~/note.md
```

The note is now in `improvements/inbox/private/`. Git ignores that folder. When somebody stages it by force, the secret scan and the commit hook refuse the commit, the hook also without Bun. Install the hook once per clone, and again after an update: `sdd secrets --install-hook`. `inbox archive` puts a private note into `improvements/inbox/private/archive/`, and a public item cannot be made from a private file.

A note can look like this:

```markdown
---
team: "..."             # Everything here is only for you
company: "..."
contact: "..."
redact_terms: ["name of their product", "name of a table"]
---

## Problem

After the second repair the same finding comes back, and the run goes on.

## Private

What else they said.
```

**`evolve scout` reads these notes too, but the models get only a part.** The program takes out the header, the sections `Private`, `Team`, `Contact`, `Internal`, `Raw` and `Customer`, names from the header, addresses, links, paths and credentials. When there is a section `Problem` (or `Public problem`), only that is used. The model sees "Private feedback note #1", not the name of the file. A note that cannot be cut up safely is not used, and the run says so.

**Nothing that comes out may repeat a note.** An idea that names the team, or that has six words in a row or 36 characters from the note, is rejected as `private_note_leak`, in whatever field it is. The log of the run is cleaned before it is written.

This is a net and not a proof. The program only knows the names that you write into the header, and a problem can say who has it without a name. So write the `Problem` section in your own words, as if everybody could read it.

**Then rebuild it here.** Make the same settings and invented data, until the same thing happens, and keep that as a test in `tests/`, or as a scenario in `e2e/scenarios/` when it needs real agents. If you cannot rebuild it, write that into the private note and wait for the next summary.

### Related Docs

- [Operations and Troubleshooting](troubleshooting-and-operations.md#passing-on-what-went-wrong)
- [Self-Improvement Arena](self-improvement-arena.md)
