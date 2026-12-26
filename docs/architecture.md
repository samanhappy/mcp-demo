# Architecture

MCP Demo is a small protocol laboratory built around one realistic business story. It keeps the
release domain independent from MCP plumbing so that the same state machine can be exercised over
stdio, stateless Streamable HTTP, modern protocol extensions, and legacy fallbacks.

The design goal is clarity rather than production infrastructure. There is one process, one shared
in-memory runtime, and a fresh protocol-facing `McpServer` where the transport needs one.

## Module boundaries

| Module                          | Responsibility                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `src/index.ts`                  | Composition root; transport selection, HTTP routes, local validation, shutdown  |
| `src/server.ts`                 | MCP surface: Tools, Resources, Prompts, Apps, subscriptions, extension fallback |
| `src/protocol/runtime.ts`       | Shared runtime and extension construction, Skill loading, request-state codec   |
| `src/protocol/schemas.ts`       | Zod contracts for structured Tool output and Event payloads                     |
| `src/domain/release-manager.ts` | Release state machine, approval rules, progress, cancellation, activity history |
| `src/domain/project.ts`         | Simulated Atlas Web project status and changelog                                |
| `src/client.ts`                 | Scripted official MCP client for complete and focused scenarios                 |
| `src/app/`                      | Browser App shared by MCP App host mode and standalone mode                     |
| `skills/release-management/`    | Real Skill manifest and referenced release checklist loaded by the server       |
| `tests/`                        | Domain tests and protocol integration tests using official SDK transports       |

Dependencies point inward conceptually: protocol handlers call the domain manager, while the
manager has no dependency on MCP servers, clients, HTTP, or stdio. Shared Zod schemas keep the
structured output explicit without moving transport concerns into the domain.

## Composition and request lifecycle

`createSharedRuntime()` constructs the objects whose lifetime spans protocol requests:

- one `ReleaseManager`, containing releases and their activity records;
- one in-memory Task store and Tasks extension;
- one Events extension and its `release.completed` registration;
- one Skills catalog loaded from `skills/`;
- one request-state codec, including its process-local signing key; and
- the path to the built, single-file App HTML.

`createMcpServer(runtime, options)` builds the protocol-facing server and registers the MCP
surface. For HTTP, `createMcpHandler` invokes that factory with request context, providing a fresh
`McpServer` for each stateless request. For stdio, `serveStdio` uses the same factory for its server
lifecycle. Both composition paths share the runtime created by `src/index.ts`.

This split avoids putting business state in a request-scoped protocol object. It also explains why
HTTP resource notifications are published through the handler-level notifier rather than relying
on a subscription set owned by a discarded request server. In stdio mode, the server-local
subscription set is sufficient for legacy subscriptions.

The HTTP process exposes only three kinds of route:

- `/mcp` for MCP messages;
- `/` and `/index.html` for the standalone dashboard; and
- `/health` for a small operational health response.

There is no REST endpoint for mutating a release. Standalone dashboard operations use the official
browser MCP Client against `/mcp`, just as external clients use their own MCP transport.

## Release state and approval safety

A merge creates a release directly in `ready-for-checks`. The normal state path is:

```text
receive merge
      |
      v
ready-for-checks --> checking --> awaiting-input
                                      |
                              configure parameters
                                      |
                                      v
                             awaiting-approval
                                      |
                         named, exact-version approval
                                      |
                                      v
                                  approved
                                      |
                              execute simulation
                                      |
                                      v
                                 releasing --> released
```

An abort during preflight or execution changes the release to `cancelled`. A duplicate merge for
the same PR returns the existing release and records nothing new, so repeated delivery cannot reset
checks, parameters, or approval.

### The execution invariant

The domain manager, not the UI or model, is the final authority. `executeRelease` requires all of
the following:

1. the release exists;
2. its status is `approved`;
3. configured parameters are present; and
4. an approval record is present.

Approval itself is accepted only in `awaiting-approval`, with configured parameters, an explicit
`approved: true`, a nonblank approver name, and a version equal to the configured version.
Configuring a release writes the parameters, clears any approval field, and returns the release to
`awaiting-approval`. Invalid or non-increasing versions are rejected before approval is requested.

The interactive `prepare_release` Tool never executes a release. Its successful approval round only
moves the release to `approved`; a separate `execute_release` call is still required. Declining an
input round does not execute anything. These checks remain in force for direct
`configure_release`/`approve_release` calls, MCP App interactions, and standalone browser calls.

## Modern multi-round requests and state integrity

The modern `prepare_release` interaction has three Tool calls and two input requests:

1. With no input response, the server returns `input_required` for `parameters`. It mints signed
   request state containing `{ step: "parameters", releaseId }`.
2. After accepted parameters arrive, the server validates them, configures the release, and returns
   `input_required` for `approval`. New signed state contains
   `{ step: "approval", releaseId, parameters }`.
3. After an accepted approval arrives, the server uses the parameters from signed state, checks the
   named approval through the domain manager, and returns the approved structured release result.

The SDK request-state codec authenticates continuation state and applies a ten-minute TTL. The
handler additionally rejects a continuation whose Tool argument `releaseId` differs from the signed
`releaseId`; this prevents a valid continuation from being redirected to another release. Accepted
input is parsed with the expected Zod schema before use.

The signing key is generated randomly for each process and is not persisted. Restarting therefore
invalidates outstanding continuations along with the rest of the in-memory state. Signing provides
integrity and expiry, not encryption: clients can inspect request state, so it must not contain
credentials or other secrets.

For a legacy stdio client, the SDK's elicitation shim presents the same two decisions as standard
elicitation exchanges. Legacy stateless HTTP cannot retain that server-initiated exchange across
fresh request servers, so `prepare_release` returns an actionable fallback message and the client
uses `configure_release` and `approve_release` directly. The domain checks and separate execution
step do not change on either path.

## Protocol-era negotiation and extension fallback

The scripted modern client uses automatic version negotiation. The legacy client selects the
SDK's legacy mode and negotiates `2025-11-25`. The server receives the negotiated era in request
context and passes it to the server factory; the main modern version exercised by this project is
`2026-07-28`.

Core Tools, Resources, Prompts, structured output, progress, and cancellation form the portable
workflow. Extensions add behavior without becoming hidden prerequisites:

- **Tasks (Beta):** `run_preflight_checks` calls `declaresTasksExtension(ctx)`. If the client
  declares Tasks, the server creates a Task and runs preflight against the Task handle's abort
  signal, reporting status through that handle. Otherwise it awaits the same domain operation in
  the Tool call, uses the request abort signal, and emits ordinary progress notifications when a
  progress token was supplied.
- **Events (Beta):** A modern client can poll a `release.completed` subscription. Legacy clients
  still receive the completed release and activity history in structured Tool output.
- **Skills over MCP (Beta):** The server loads the actual `release-management` Skill and can expose
  its manifest and verified reference through the Skills extension. The workflow remains callable
  through ordinary Tools and Resources when a client does not use that extension.
- **MCP Apps (stable):** `registerAppTool` and `registerAppResource` associate
  `show_release_dashboard` with `ui://release/dashboard.html`. Every App Tool result also includes
  readable text and structured content, so a host without App rendering can continue.

This is capability degradation, not a second implementation of the release workflow. All paths
converge on the same manager methods and safety checks.

## App host and standalone modes

The Vite build produces one self-contained HTML document at `dist/app/index.html`.

### MCP App host mode

The server registers the document as `ui://release/dashboard.html` with the MCP Apps resource MIME
type and inline/fullscreen display metadata. An App-capable host retrieves that resource and hosts
the UI according to the MCP Apps contract. The UI communicates through the App/host bridge rather
than requiring a bespoke release HTTP API.

The App is optional presentation. Tool annotations, readable messages, structured release data,
and resource reads remain useful in text-only hosts.

### Standalone browser mode

The same built document is served at `/`. In standalone mode it uses the official browser MCP
Client and Streamable HTTP to call `/mcp` directly. There is no parallel REST representation of the
release state machine. The standalone UI therefore exercises the same discovery, Tool, Resource,
progress, and approval paths as other clients rather than maintaining local release mutations.

The two modes differ in who owns the client connection: an MCP host in App mode, or the page's own
browser client in standalone mode. Neither mode relaxes server-side approval enforcement.

## Testing strategy

`tests/release-manager.test.ts` verifies domain behavior independently of MCP: state transitions,
semantic-version validation, idempotent merges, explicit approval, execution, progress, and
cancellation.

`tests/server.test.ts` uses official SDK clients and servers. The modern workflow test combines
`createMcpHandler` and `StreamableHTTPClientTransport` in-process, exercising real HTTP handler
semantics without opening a network port. Other tests cover legacy initialization, elicitation and
resource subscriptions, legacy HTTP direct-tool fallback, cancellation, and redirected signed-state
rejection. In-memory linked transports isolate focused protocol behavior where a full HTTP stack is
unnecessary.

The CI workflow additionally runs `pnpm client -- workflow --stdio`, which spawns the actual stdio
child process and completes the full workflow over `StdioClientTransport`.

## Explicit limitations

- All business effects are simulated. Names such as build, registry publication, and announcement
  describe protocol progress only; no external system is called.
- Runtime state is local to one process and is not durable. This includes releases, Tasks, Event
  delivery state, subscriptions, and signing keys. The design is not horizontally scalable.
- Tasks, Events, and Skills over MCP are Beta/experimental demonstrations. MCP Apps is stable, but
  host UI support varies. Clients should use capability negotiation and retain the documented
  fallbacks.
- The server has no application authentication or authorization. Its loopback default and local
  host/origin checks are appropriate for a local demo, not exposure to an untrusted network.
- Signed request state is not encrypted and expires after ten minutes. A process restart ends
  outstanding rounds.
- The healthcheck reports process availability only. It is not a durable-storage, queue, or
  external-service health assessment.
