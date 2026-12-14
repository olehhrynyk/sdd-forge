---
name: sdd-api-scan
description: Optional Preparation stage for the Backend API pack. Scans OpenAPI specs, router definitions, auth middleware, and DB schemas into .sdd/scan-results/*.yaml before discovery.
disable-model-invocation: true
---

# SDD API Scan (Backend API Pack — Optional Prep)

## Overview

Catalogs existing API routes, request/response schemas, authentication middleware, and migration state into `.sdd/scan-results/` so `/sdd-explainer` operates on exact contract facts.

## When to Use

- Before `/sdd-explainer` when modifying or extending an existing HTTP/gRPC backend service.
- At the start of a Tier 3 Full Re-run (`MAJOR`) when public contracts or auth models change.

**When NOT to Use:** Greenfield libraries with no HTTP/gRPC transport layer.

## Process

1. **Discover Contracts & Routes**:
   - Inspect OpenAPI/Swagger specs, Protobuf definitions, router mounts, and DB schema/migration directories.
2. **Capture Structural Metadata Only**:
   - Record endpoint paths, HTTP methods, auth middleware requirements, schema versions, and breaking-change risk flags.
   - Never capture `.env` secrets, API keys, or production credentials.
3. **Persist Scan Results**:
   - Write `.sdd/scan-results/api-surface.yaml` and register its path under `.sdd/context.yaml#artifacts.scan_results`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I remember the routes from earlier; no need to scan the OpenAPI spec." | Stale mental models cause accidental breaking changes for downstream clients. Scan the actual contract surface first. |

## Exit Criteria

- [ ] `.sdd/scan-results/api-surface.yaml` written with zero secrets.
- [ ] Registered in `.sdd/context.yaml#artifacts.scan_results`.
