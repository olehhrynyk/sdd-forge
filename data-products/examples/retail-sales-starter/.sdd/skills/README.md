# Product-Scoped Skills (`.sdd/skills/`)

Drop any custom skill directory (`<skill-name>/SKILL.md`) or multi-skill pack here, then run `bun run compile`.
Skills placed here are compiled **only** into this project's agent runtimes (`.claude/skills/`, `.agents/skills/`, `.agent/skills/`) with zero leakage to other projects.

Or manage product skills via CLI:
- `bun run skills list`
- `bun run skills scout [--apply]`
- `bun run skills add <local-path | owner/repo/path>`
- `bun run skills check`
