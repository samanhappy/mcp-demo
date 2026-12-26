---
name: release-management
description: Coordinate a safe, interactive software release after a pull request merges. Use for preflight checks, release parameters, human approval, simulated deployment, and release completion events.
---

# Release Management

Use this skill to guide the MCP Demo release workflow. The business systems are simulated, but every interaction uses MCP.

## Workflow

1. Receive the merged pull request with `receive_pull_request_merge`.
2. Read `project://status` and `project://changelog` before making release decisions.
3. Run `run_preflight_checks` and wait for every simulated check to pass. Clients with Tasks may poll the returned task; other clients receive an ordinary long-running tool result.
4. Collect a semantic version, channel, and notes. `prepare_release` demonstrates a signed, two-round MCP interaction. Clients without elicitation can call `configure_release` directly.
5. Obtain explicit approval from a named person for the exact configured version. Never treat a request to start the workflow as release approval.
6. Open `show_release_dashboard` when an interactive MCP App is useful. Text and structured results remain sufficient without Apps support.
7. Call `execute_release` only after approval. Report progress and emit `release.completed` when the simulated deployment finishes.

See [references/release-checklist.md](references/release-checklist.md) for the operator checklist.

## Safety

- Never execute before preflight checks pass and explicit approval matches the configured version.
- A declined or cancelled interaction leaves the release unexecuted.
- Duplicate merge events are idempotent and must not erase approval or progress.
- Do not request credentials, tokens, or real CI/CD access.
