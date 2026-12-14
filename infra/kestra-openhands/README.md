# Self-Hosted Kestra + OpenHands Production Stack (Opt-In)

> **Default stays local:** The Pluggable SDD Framework keeps `factory.runner: local` by default (zero Docker required). Use this stack when you want **durable multi-day human gates in Kestra UI** and **container-sandboxed, model-agnostic OpenHands workers** (Anthropic, OpenAI, Gemini, Bedrock, Azure, or air-gapped Ollama/vLLM).

## Architecture

1. **SDD Governance Core (`bun src/cli.ts`)**: Canonical `.sdd/` specs, ODPS 4.0 + ODCS v3.1, deterministic stage gatekeepers (`sdd check`), ADRs (`.sdd/adr/`), and `docs/SOLUTION-ARCHITECTURE.md`.
2. **Kestra (`http://localhost:8080`)**: Durable workflow engine with native `Pause` UI forms for Gate 2 (`data_steward`) & Gate 6 (`tech_lead`), `LoopUntil` bounded review/fix cycles, retries, RBAC, and secrets.
3. **OpenHands (`http://openhands:3000`)**: Sandboxed agent worker harness executing each SDD role in an isolated container via `--driver openhands`.

## Quick Start

### 1. Opt Your Active Data Product into Kestra Runner (keeps `local` runnable too)
```bash
# Export .kestra/sdd-factory.yaml (or pass --factory-runner local,kestra)
bun run stack -- --factory headless --factory-runner kestra
```

To switch back to pure local (and prune `.kestra/`):
```bash
bun run stack -- --factory headless --factory-runner local
```

### 2. Configure Environment & Start Containers
```bash
cp infra/kestra-openhands/.env.example infra/kestra-openhands/.env
# Edit infra/kestra-openhands/.env with your LLM_MODEL, LLM_API_KEY, and CUSTOMER_EMAIL_SALT

docker compose -f infra/kestra-openhands/docker-compose.yml up -d
```

### 3. Import & Run the Compiled SDD Flow in Kestra
1. Open **Kestra UI** at `http://localhost:8080`.
2. Import the compiled flow from your active Data Product:
   `data-products/commerce/customer-orders/.kestra/sdd-factory.yaml`
3. Click **Execute** and pick your drivers per role (e.g., `driver=openhands`, `reviewer_driver=openhands` or `codex-cli`, `openhands_model=anthropic/claude-sonnet-4-6`, `autonomous=false` for Kestra UI Pause forms or `true` for zero-human mode).

## Using `--driver openhands` Directly from Local CLI (Without Kestra)

You can also use the OpenHands driver directly with the default `local` runner:

```bash
# Option A: Point at a running OpenHands Agent Server (Docker or K8s)
SDD_OPENHANDS_SERVER_URL=http://localhost:3000 \
SDD_OPENHANDS_MODEL=anthropic/claude-sonnet-4-6 \
bun run factory run -- --driver openhands --preset demo --review-phases --yes

# Option B: Use local OpenHands headless CLI (`uv tool install openhands-ai`)
SDD_OPENHANDS_MODEL=openai/gpt-5.4 \
bun run factory run -- --driver openhands --reviewer-driver codex-cli --preset demo --yes

# Option C: Air-gapped local model via Ollama ($0.00 estimated cost)
SDD_OPENHANDS_MODEL=ollama/qwen2.5-coder:32b \
LLM_BASE_URL=http://localhost:11434 \
bun run factory run -- --driver openhands --preset demo --yes
```

## Pre-Flight Cost Estimation
```bash
SDD_OPENHANDS_MODEL=gemini/gemini-2.5-pro bun run estimate -- --driver openhands --preset prod
```
