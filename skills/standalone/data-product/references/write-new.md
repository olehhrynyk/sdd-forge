# Write a new data product

For a table or dataset that has no contract yet. The result is two files that pass the check, in status `draft`, with every open question marked.

## 1. Collect what the repository already says

- **Columns, types, keys, nulls:** DDL and migrations, dbt models with their `schema.yml`, ORM classes. Prefer the code that creates the table over the one that reads it.
- **Meaning:** the query or job that fills the table. It shows the grain (what one row stands for), units, time zone and filters.
- **Quality:** tests that exist, such as dbt tests and `CHECK` constraints.
- **Conventions:** other contracts and products, and `data-product-policy.yaml`. The policy lists what the company asks for, so read it before the interview.

Keep the source of each fact, as file and line. With access to the database, read its schema, not its rows.

## 2. Ask what only a person knows

Ask everything in one round, each question with your proposal and where it comes from. Leave out what step 1 has answered.

1. **Owner:** which person answers for the data, in which team and domain?
2. **Use:** who may use it (public, internal, private), for what, and what is it not for?
3. **Grain:** "One row is one order, without cancelled ones. Is that right?"
4. **Personal data:** go through the columns that could hold it, and propose a classification for each.
5. **Service levels:** how fresh, how available? Only what somebody measures, as a number with a unit.
6. **Quality:** which limits have to hold, and which only warn?
7. **Platform:** where do consumers read it?

An answer such as "I don't know yet" is fine. It becomes a `TODO`, not a guess.

## 3. Write the files

Start from [../templates/contract.odcs.yaml](../templates/contract.odcs.yaml) and [../templates/product.odps.yaml](../templates/product.odps.yaml), next to the ones the repository has. Their values are an example: replace every one, and remove what does not apply.

- **A value from another contract is a guess about this table**, however likely it is. That is mostly the currency, the domain, the server and the usual classification. Mark each one: `domain: commerce # TODO: taken from orders, confirm`. The same goes for a unit that only the name of a column suggests.
- `status: draft` and `version: 0.1.0`. The ids follow the ones that exist, and never change later, because consumers link to them.
- Every column has a `logicalType`, `physicalType` and `description`, with unit and time zone where they matter.
- Each fact is in one file: columns, quality and service levels in the contract; ownership and ports in the product.
- One output port for each way to read the data, with the `contractId` of the contract.
- For what is open, write `"TODO: <the question>"`, in quotes, where any text is allowed. For a number, a word from a list or a whole block that is not complete, such as a server without its account, leave it out and write a comment: `# TODO: <the question>`.

## 4. Check

Run `check` on both files. Fix every error that you can fix without an answer. What is left are the `todo` warnings, and rules of the company that wait for the same answers, such as an owner who is not known yet.

## 5. Hand over

Show the user:

- The files, and one line on what one row stands for.
- What was decided by whom: from the code (with file and line), from the user, or proposed by you.
- The open questions.
- What makes it `active`: no `TODO` left, the owner agrees, and a check against the real data passes (`datacontract test`). Leave the status at `draft` until the user says so.
