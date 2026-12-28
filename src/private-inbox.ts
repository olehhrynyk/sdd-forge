/**
 * The folder for notes about a team that uses SDD Forge. This repository is public and theirs is not, so Git ignores the
 * folder, and nothing that commits takes a file of it. Without imports, so that everything can use it.
 */
export const INBOX = "improvements/inbox";
export const PRIVATE_INBOX = `${INBOX}/private`;

/** Also in a repository that has the framework in a folder, and in any spelling: on macOS `Private/` is the same folder. */
export const isPrivateInboxPath = (file: string): boolean => /(?:^|\/)improvements\/inbox\/private(?:\/|$)/i.test(file.replaceAll("\\", "/").replace(/\/+/g, "/"));

/** For Git, the same as `isPrivateInboxPath`. */
export const PRIVATE_INBOX_PATHSPECS = [`:(top,icase)${PRIVATE_INBOX}`, `:(top,icase,glob)**/${PRIVATE_INBOX}/**`];

/** Instead of the name of a file there, which can be the name of a company. */
export const PRIVATE_INBOX_REFUSAL = `A note in ${PRIVATE_INBOX}/ stays on this computer and is never committed. Take it out again: git restore --staged ${PRIVATE_INBOX}`;
