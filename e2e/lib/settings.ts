/** Settings of the end-to-end tests, from the environment or a `.env` file at the root of this repository (see `.env.example`). */
const setting = (name: string) => process.env[name]?.trim() || undefined;

export const settings = {
  /** `owner/name` of the private GitHub repository for the pull-request scenario. */
  githubRepo: () => setting("SDD_E2E_GITHUB_REPO"),
  /** Models to test with. Without them: Claude's sonnet, and the model in your own Codex configuration. */
  claudeModel: () => setting("SDD_E2E_CLAUDE_MODEL"),
  codexModel: () => setting("SDD_E2E_CODEX_MODEL"),
};
