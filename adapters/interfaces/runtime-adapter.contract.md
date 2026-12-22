# Runtime Adapter Contract

A **Runtime Adapter** compiles canonical SDD definitions (`.sdd/`, `skills/core/`, and enabled `skills/packs/*/`) into the native discovery, invocation, hook, and model-routing conventions of a specific AI coding harness (Claude Code, Codex, Gemini CLI, Cursor, Copilot, Antigravity, etc.).

## Required Adapter Properties

Every runtime adapter spec under `adapters/runtimes/<runtime>.yaml` MUST declare:

1. **Identity & Discovery**
   - `id`: Stable kebab-case runtime ID (`claude-code`, `codex`, etc.).
   - `instruction_file`: Project-level steering/instruction target (e.g., `CLAUDE.md`, `AGENTS.md`) that imports `.sdd/constitution.md` and `.sdd/glossary.md`.
   - `skills_dir`: Native directory where portable `SKILL.md` directories are symlinked or copied (e.g., `.claude/skills/`, `.agents/skills/`).
   - `mcp_config` (optional): The tool's own file for MCP servers, when it does not read `.mcp.json`. `settings` (optional) adds other keys to it.
   - `commands_dir` (optional): Native slash-command wrapper output directory (e.g., `.claude/commands/`, `.gemini/commands/`).
2. **Invocation Semantics**
   - How user-invoked stage commands (`disable-model-invocation: true`) map to native entrypoints (slash commands, `$skill` syntax, or TOML wrappers).
   - How model-invoked supporting skills remain discoverable without polluting user command menus.
3. **Tool & Primitive Mapping (`tool_map`)**
   - Explicit mapping from canonical abstract operations (`spawn_subagent`, `ask_user`, `task_track`, `invoke_skill`, `run_shell`) to native runtime tools.
   - Emits a concise `references/<runtime>-tools.md` sheet when the runtime differs from canonical tool names (the `pstack-claude` pattern), avoiding forks of every `SKILL.md`.
4. **Model Tier Resolution (`model_tiers`)**
   - Resolves logical tiers from `.sdd/config.yaml#model_policy` (`reasoning`, `balanced`, `fast`, `panel`) into native model identifiers and effort/reasoning flags (e.g., Claude `effort` vs Codex `reasoning_effort`). `{}` when the person picks the model in the tool.
5. **Lifecycle Hooks & Fallbacks (`hooks` & `degradation`)**
   - Declares which deterministic hooks (`session_start`, `pre_tool_use`, `post_tool_use`) the runtime supports natively.
   - Declares explicit fallbacks when hooks or nested subagents are unsupported (e.g., manual `/sdd-check` enforcement; sequential isolated review passes).
6. **Generator Obligations (`obligations`)**
   - Every emitted file carries a generator-owned marker so `sdd compile --check` detects stale or hand-modified generated artifacts in CI.
