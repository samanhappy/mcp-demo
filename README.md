# MCP Demo

**Experience MCP through real-world workflows.**

A comprehensive, scenario-driven demonstration of modern MCP capabilities. MCP Demo turns a
familiar software-release process into an end-to-end protocol exercise: discover context, run
asynchronous checks, collect structured input, require explicit human approval, observe live
updates, and complete a simulated release.

The business systems are simulated, but the protocol calls are real. The project uses the
official MCP TypeScript SDK v2 split packages and includes both stdio and stateless Streamable
HTTP transports. It requires no GitHub account, CI/CD service, API key, or LLM.

## What you can explore

- **A complete workflow, not isolated snippets.** Follow a merged pull request through preflight,
  configuration, approval, and release.
- **Modern MCP interactions.** Exercise Tasks, Events, Skills over MCP, signed multi-round
  requests, progress, cancellation, subscriptions, and structured output.
- **Interactive MCP Apps.** Open the Release Dashboard through `ui://release/dashboard.html`, or
  use the same dashboard as a standalone browser MCP client.
- **Deliberate compatibility.** Compare modern MCP `2026-07-28` with legacy MCP `2025-11-25` and
  see direct-tool and elicitation fallbacks.
- **A visible safety invariant.** Simulation can start only after a named person explicitly
  approves the exact configured version.
- **No external side effects.** Pull requests, project data, checks, builds, registry publication,
  and announcements are all local simulations.

## Quick start

### Prerequisites

- Node.js 22 or newer; Node.js 24 is recommended and is used by CI and Docker.
- pnpm 10.34.9. The version is pinned by `packageManager` in `package.json`; Corepack can activate
  it with `corepack enable`.

### Run directly with npx

No checkout or global installation is required. This starts the HTTP server on
`http://127.0.0.1:3000`:

```bash
npx -y @samanhappy/mcp-demo
```

Open `http://127.0.0.1:3000/` for the Release Dashboard, or connect an MCP client to
`http://127.0.0.1:3000/mcp`. Set `PORT` or `HOST` to override the default listen address.

For an MCP host that launches stdio servers, use:

```json
{
  "mcpServers": {
    "mcp-demo": {
      "command": "npx",
      "args": ["-y", "@samanhappy/mcp-demo", "--transport", "stdio"]
    }
  }
}
```

### Install and run from source

```bash
git clone https://github.com/samanhappy/mcp-demo.git
cd mcp-demo
pnpm install --ignore-workspace
pnpm dev
```

`pnpm dev` builds the App and starts the HTTP server with automatic server-side reloads. By
default, it listens only on `127.0.0.1:3000`:

| Address                        | Purpose                                 |
| ------------------------------ | --------------------------------------- |
| `http://127.0.0.1:3000/`       | Standalone Release Dashboard            |
| `http://127.0.0.1:3000/mcp`    | Stateless Streamable HTTP MCP endpoint  |
| `http://127.0.0.1:3000/health` | Local container and process healthcheck |

The standalone dashboard uses the official browser MCP Client against `/mcp`. It does not
introduce a parallel REST API for release operations.

For a production-style local build, use:

```bash
pnpm build
pnpm start
```

## Run the complete scenario immediately

The scripted client can spawn its own stdio server and run the modern workflow from beginning to
end:

```bash
pnpm client -- workflow --stdio
```

This path uses real `StdioClientTransport` communication with a child server process. The client
accepts the simulated merge, runs preflight as a Task, responds to both interactive rounds,
observes resource changes and release progress, subscribes to `release.completed`, and executes
only after the approval round.

To run the same workflow against the HTTP server started with `pnpm dev` or `pnpm start`:

```bash
pnpm client -- workflow
```

## Release Management walkthrough

The scenario concerns a simulated project named **Atlas Web**, currently at version `0.1.0`. A host
following the bundled `release-management` Skill proceeds through these steps:

1. **Receive a merged pull request.** `receive_pull_request_merge` accepts the simulated merge of
   PR #42 and creates `release-42`. The release records that the real `release-management` Skill
   was loaded. Repeating the same merge is idempotent and does not reset progress or approval.
2. **Read project context.** `project://status` provides repository health and active releases;
   `project://changelog` provides the pending changes. The `release_briefing` Prompt can assemble
   a release-manager briefing without invoking an LLM.
3. **Run preflight.** `run_preflight_checks` simulates unit tests, changelog validation, and
   artifact integrity checks. A modern client that declares Tasks receives a Task to poll. Other
   clients receive an ordinary long-running tool result, with progress notifications when they
   supply a progress token. Cancellation moves an interrupted operation to `cancelled`.
4. **Configure interactively.** `prepare_release` first requests a semantic version greater than
   `0.1.0`, a `stable` or `beta` channel, and release notes. The scripted client chooses `0.2.0`,
   `stable`, and a sample notes string.
5. **Approve explicitly.** A second round requests a named approver and an unambiguous approval.
   The modern flow carries the release ID through the interaction and the accepted parameters into
   the approval round in signed request state. The SDK's legacy elicitation shim drives the same
   workflow for older stdio clients. Legacy stateless HTTP uses direct Tool calls because a fresh
   request-scoped server cannot retain a push-elicitation exchange.
   Clients without interactive elicitation can call `configure_release` and `approve_release`
   directly; approval must still name a person and match the configured version exactly.
6. **Inspect the App, if supported.** `show_release_dashboard` returns text and structured data and
   references the interactive App resource at `ui://release/dashboard.html`. Hosts without MCP Apps
   support can continue with the ordinary tool results.
7. **Execute the simulation.** `execute_release` is rejected unless the release is approved. Once
   the safety gate passes, it reports build, registry-publication, and announcement progress, but
   performs no real external operation.
8. **Observe completion.** Release resources change as the workflow advances. Modern clients can
   subscribe to the `release.completed` Event; all clients can inspect structured tool output and
   the protocol-relevant activity feed returned by `get_release`.

The main state path is:

```text
ready-for-checks -> checking -> awaiting-input -> awaiting-approval
                 -> approved -> releasing -> released
```

An aborted asynchronous operation enters `cancelled` instead.

## Explore capabilities independently

Start `pnpm dev` in one terminal, then run any of these commands in another:

```bash
pnpm client -- workflow       # Complete modern release workflow
pnpm client -- discovery      # List Tools, Resources, and Prompts; read project status
pnpm client -- skills         # Discover and read the Skill and its verified reference
pnpm client -- tasks          # Start preflight as a Task and poll it to completion
pnpm client -- events         # Subscribe to and receive release.completed
pnpm client -- subscriptions # Subscribe to release resource updates
pnpm client -- cancellation  # Abort preflight after progress and verify cancelled state
pnpm client -- legacy        # Complete the workflow with legacy negotiation and fallbacks
```

Each focused scenario uses its own simulated PR number, so they can run independently against the
same server. Restart the server to repeat a scenario from its initial state.

The default HTTP endpoint is `http://localhost:3000/mcp`. Select another endpoint with `--url`:

```bash
pnpm client -- discovery --url http://localhost:3000/mcp
```

Add `--stdio` to spawn a stdio server instead of connecting over HTTP. The full stdio workflow is:

```bash
pnpm client -- workflow --stdio
```

## Protocol coverage

Modern means MCP `2026-07-28`; legacy means MCP `2025-11-25`. Tasks, Events, and Skills over MCP
are Beta extension demonstrations. MCP Apps support is stable, although individual hosts can
still differ in the UI capabilities they expose.

| Capability           | Status             | Demonstration in this project                                                | Legacy degradation or fallback                         |
| -------------------- | ------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------ |
| Tools                | Stable             | Eight release and dashboard Tools with validated inputs                      | Fully available                                        |
| Resources            | Stable             | Project status, changelog, and per-release JSON resources                    | Fully available                                        |
| Prompts              | Stable             | `release_briefing` builds a contextual release-manager message               | Fully available                                        |
| Discovery            | Stable             | List Tools, Resources, and Prompts through the official client               | Fully available                                        |
| Stateless Requests   | Stable             | Fresh HTTP `McpServer` instances over one shared business runtime            | Available for either negotiated protocol era           |
| Structured Output    | Stable             | Release, dashboard URI, and activity returned beside readable text           | Fully available                                        |
| Elicitation          | Stable             | Collect release parameters and explicit approval                             | Push elicitation on stdio; direct Tools on legacy HTTP |
| Multi-round Requests | Modern interaction | Two continuations with signed `requestState` and named input responses       | SDK shim on stdio; direct configure/approve on HTTP    |
| Progress             | Stable             | Direct preflight and release progress notifications                          | Available when the request supplies a progress token   |
| Cancellation         | Stable             | Abort an in-flight operation and retain its `cancelled` state                | Fully available                                        |
| Subscriptions        | Stable             | Receive `notifications/resources/updated` and reread release state           | Legacy resource subscriptions on stdio                 |
| Tasks                | Beta, experimental | Create and poll an asynchronous preflight Task                               | Direct long-running Tool call with progress fallback   |
| Events               | Beta, experimental | Poll a subscription for the `release.completed` Event                        | Use structured output and the activity feed instead    |
| Skills over MCP      | Beta, experimental | Discover and read `release-management` and its checklist over MCP            | Not required for the legacy workflow                   |
| MCP Apps             | Stable             | App Tool plus `ui://release/dashboard.html`, with inline/fullscreen metadata | Text and structured Tool results remain sufficient     |
| stdio                | Stable             | Spawn a real child server and run the complete workflow                      | Supported                                              |
| Streamable HTTP      | Stable             | Stateless `/mcp` endpoint using the official server and client transports    | Supported with negotiated legacy behavior              |
| Legacy degradation   | Compatibility path | Modern extensions are optional rather than workflow prerequisites            | Legacy-mode client can complete the release safely     |

## Connect an MCP host

Configuration keys vary between hosts. These examples show the essential stdio and HTTP settings;
adapt the outer structure to your host's configuration format.

### stdio

The published package can be launched directly by an MCP host:

```json
{
  "mcpServers": {
    "mcp-demo": {
      "command": "npx",
      "args": ["-y", "@samanhappy/mcp-demo", "--transport", "stdio"]
    }
  }
}
```

For a source checkout, run `pnpm build` and use `node` with
`/absolute/path/to/mcp-demo/dist/index.js --transport stdio` instead. The server reserves stdout
for MCP and writes diagnostic logs to stderr.

### Streamable HTTP

Start the server with `pnpm dev`, `pnpm start`, or `pnpm http`, then configure:

```json
{
  "mcpServers": {
    "mcp-demo": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp"
    }
  }
}
```

A host may supply its own LLM for conversational interaction, but this repository neither bundles
nor requires one for its scripted scenarios.

## Architecture

The composition root selects stdio or HTTP. Both transports use the same server factory and one
shared business runtime per process:

```text
MCP host / scripted client / standalone browser
                    |
             stdio or HTTP /mcp
                    |
       negotiated McpServer + extensions
                    |
       shared runtime and ReleaseManager
                    |
        simulated releases and activity
```

HTTP creates a fresh protocol server for each stateless request while retaining releases, Tasks,
Events, Skills, and the request-state codec in the shared runtime. The domain layer owns state
transitions and the approval invariant; protocol handlers adapt those operations to MCP. The App
is served as an MCP App resource and as a standalone browser client, not as a second business
backend.

See [docs/architecture.md](docs/architecture.md) for module boundaries, negotiation, state
integrity, fallbacks, and the execution safety invariant.

## Configuration

| Variable        | Default     | Effect                                                       |
| --------------- | ----------- | ------------------------------------------------------------ |
| `DEMO_DELAY_MS` | `350`       | Delay in milliseconds for each simulated asynchronous stage  |
| `PORT`          | `3000`      | HTTP listen port                                             |
| `HOST`          | `127.0.0.1` | HTTP listen address; the Docker image sets `0.0.0.0` instead |

For example:

```bash
DEMO_DELAY_MS=50 PORT=3100 pnpm dev
pnpm client -- workflow --url http://localhost:3100/mcp
```

## Testing and checks

```bash
pnpm test          # 14 domain and SDK integration tests
pnpm check         # ESLint, TypeScript, tests, server build, and App build
pnpm format        # Format the project with Prettier
pnpm format:check  # Verify formatting without changing files
```

The tests cover release state transitions, validation, idempotent merge delivery, approval
enforcement, progress, and cancellation. Protocol integration tests use real SDK clients and
servers, including `createMcpHandler` with `StreamableHTTPClientTransport` in-process. They also
cover legacy initialization, elicitation and resource subscriptions, legacy HTTP direct-tool
fallback, plus rejection of a signed continuation redirected to another release.

CI runs formatting, `pnpm check`, and the complete workflow through an actual spawned stdio server.
The full spawned stdio workflow has also been verified locally.

## Run locally with Docker

Build and run a local image; nothing is published to a registry:

```bash
docker build -t mcp-demo:local .
docker run --rm --name mcp-demo -p 127.0.0.1:3000:3000 mcp-demo:local
```

Then open `http://127.0.0.1:3000/` or connect an MCP client to
`http://127.0.0.1:3000/mcp`. The multi-stage Node 24 Alpine image builds the App and server inside
Docker, retains only production dependencies, runs as the unprivileged `node` user, and checks
`/health`. To inspect that endpoint from the host:

```bash
curl http://127.0.0.1:3000/health
```

This repository intentionally has no Compose file, image-publishing workflow, or public deployment
configuration.

## Known limitations

- **Experimental extensions:** Tasks, Events, and Skills over MCP are Beta and may change with the
  SDK or protocol. MCP Apps is stable, but host support and available display behavior vary.
- **Two protocol eras:** The modern path targets MCP `2026-07-28`. The legacy `2025-11-25` path
  omits modern extension requirements and uses direct Tool calls, progress, and elicitation
  fallbacks where necessary. Not every host implements every capability.
- **Single-process memory:** Releases, Tasks, Event state, subscriptions, and the request-state
  signing key are in memory. Restarting loses them; multiple replicas do not form a shared system.
- **Simulated effects:** No real GitHub webhook, source repository, build, package registry,
  deployment, or announcement is touched. The project is deliberately safe to run offline after
  dependencies are installed.
- **Local trust model:** There is no application authentication or authorization. HTTP defaults to
  loopback and applies local host/origin validation. Do not expose the demo as a public service.
- **Integrity, not confidentiality:** Multi-round request state is signed and expires after ten
  minutes, but it is not encrypted. Do not place secrets in release parameters or approval input.
- **No durable operations:** Cancellation and state transitions are demonstrations, not a durable
  job queue, transactional workflow engine, or production release system.

## License

[MIT](LICENSE)
