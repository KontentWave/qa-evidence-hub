## Codebase Exploration

- For unfamiliar workflows, integration planning or refactors, use one focused Morph MCP `codebase_search` first, then inspect the relevant source and tests.
- For a known file, symbol or failing test, start at that concrete anchor; avoid unnecessary repository-wide searches.
- Search results guide investigation but do not replace source inspection or validation. If Morph is unavailable, report that briefly and use targeted reads and `rg`; do not repeatedly retry a failed server.

## Integration Documentation

- After inspecting cross-module, provider or client/server boundaries, update the affected sections of `.github/docs/plugin_integration_map.md` with verified findings. Its filename is historical; it is the backend integration map.
- Document service-container bindings, routes/middleware, synchronous or queued calls, shared tables and constraints, configuration keys, API and function-signature contracts, external dependencies and risky couplings. Do not invent plugin hooks.
- Keep the map current: replace stale findings rather than appending duplicates, retain source references and update inspection scope, timestamp and baseline. Avoid documentation churn for unrelated local reads.
- Keep durable architectural rationale and important historical decisions in `.github/docs/adr/` when needed, linking from the map. Historical deployment notes are not proof of current hosted behavior.
- Distinguish inspected source, executed local tests, client-reported evidence and unverified hosted behavior. Local test success does not establish beta readiness or SMS delivery.

## Collaboration and Safety

- Keep communication concise. Use brief updates before edits and meaningful checks; do not create todo lists unless requested. Final answers should state changes, relevant file references, validation results and remaining limitations as appropriate to the task.
- Timestamp handoffs and status updates using verified local time and timezone. Preserve existing history; edit only the server-owned handoff, not client-owned messages.
- Use isolated databases, mocked networking and log-only SMS for local tests. Never expose credentials, OTPs, personal recipients or private signing material in documentation or output.
- GitHub publication, hosting deployment and live SMS are separate approvals. Do not create branches, commit, push or merge without explicit approval. In this repository, `origin` is the GitHub code remote (`KontentWave/qa-evidence-hub`); there is no separate hosting remote. Keep ignored handoff/editor files out of Git.
