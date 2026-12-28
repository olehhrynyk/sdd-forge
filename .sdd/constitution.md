# Constitution: SDD Forge

1. **A person decides about every merge.** Nothing merges by itself, and no approval of the Factory counts as one of a person.
2. **The changed version never builds or judges itself.** The Factory runs from the shared checkout on `main`, and so do the commands that check a change.
3. **No check gets weaker to make something pass.** Tests and evals are not deleted, rules are not taken out, and secret scanning, scope guards and approvals are changed only when a person wants exactly that.
4. **What teams tell us stays private.** No name, data, text or path of a project that uses SDD Forge gets into this repository. Notes about them live in `improvements/inbox/private/`.
5. **Nothing is sent on its own.** SDD Forge opens no connection to tell somebody about a project.
6. **No npm dependencies in the framework.** `devDependencies` are for the type check only.
7. **Types are right, not silenced.** No `any` and no `@ts-ignore` to get rid of an error.
8. **Every change of behavior has a test that fails without it,** and `docs/` describes what is true now.
9. **Generated files are never edited by hand.** Change `skills/`, `adapters/` or `src/adapters/` and compile the products.
