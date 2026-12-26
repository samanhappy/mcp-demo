import { readFile } from 'node:fs/promises';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import {
  acceptedContent,
  inputRequired,
  McpServer,
  ResourceTemplate,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { declaresTasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import * as z from 'zod/v4';
import { getProjectStatus, PROJECT_CHANGELOG } from './domain/project.js';
import {
  DEFAULT_PULL_REQUEST,
  type PullRequest,
  type Release,
  type ReleaseProgress,
} from './domain/release-manager.js';
import {
  APP_RESOURCE_URI,
  releaseResourceUri,
  type ReleaseRequestState,
  type ServerRequestEra,
  type SharedRuntime,
} from './protocol/runtime.js';
import {
  approvalResponseSchema,
  releaseParametersSchema,
  releaseResultSchema,
} from './protocol/schemas.js';

export interface DemoServerOptions extends ServerRequestEra {
  publishResourceUpdated?: (uri: string) => void;
  statelessHttp?: boolean;
}

const mergeInputSchema = z.object({
  number: z.number().int().positive().default(DEFAULT_PULL_REQUEST.number),
  title: z.string().min(1).default(DEFAULT_PULL_REQUEST.title),
  author: z.string().min(1).default(DEFAULT_PULL_REQUEST.author),
  mergeCommit: z.string().min(7).default(DEFAULT_PULL_REQUEST.mergeCommit),
  mergedAt: z.iso.datetime().default(DEFAULT_PULL_REQUEST.mergedAt),
});

const releaseIdInputSchema = z.object({ releaseId: z.string().min(1) });
const optionalReleaseIdInputSchema = z.object({ releaseId: z.string().min(1).optional() });

function textError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function releaseResult(runtime: SharedRuntime, release: Release, message: string): CallToolResult {
  const activity = runtime.manager.getEvents().filter((event) => event.releaseId === release.id);
  return {
    content: [
      {
        type: 'text',
        text: `${message}\n\n${release.id} is ${release.status}. Dashboard: ${APP_RESOURCE_URI}`,
      },
    ],
    structuredContent: { message, dashboardUri: APP_RESOURCE_URI, release, activity },
  };
}

async function reportProgress(ctx: ServerContext, update: ReleaseProgress) {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return;
  await ctx.mcpReq.notify({
    method: 'notifications/progress',
    params: { progressToken, ...update },
  });
}

export function createMcpServer(runtime: SharedRuntime, options: DemoServerOptions): McpServer {
  const server = new McpServer(
    { name: 'mcp-demo', version: '0.1.0' },
    {
      capabilities: { resources: { subscribe: true, listChanged: true } },
      extensions: [runtime.tasks, runtime.events, runtime.skills],
      requestState: { verify: runtime.requestState.verify },
    },
  );
  const subscribedUris = new Set<string>();

  server.server.setRequestHandler('resources/subscribe', (request) => {
    subscribedUris.add(request.params.uri);
    return {};
  });
  server.server.setRequestHandler('resources/unsubscribe', (request) => {
    subscribedUris.delete(request.params.uri);
    return {};
  });

  const publishRelease = async (releaseId: string) => {
    const uri = releaseResourceUri(releaseId);
    if (options.publishResourceUpdated) {
      options.publishResourceUpdated(uri);
    } else if (options.era === 'modern' || subscribedUris.has(uri)) {
      await server.server.sendResourceUpdated({ uri }).catch(() => {});
    }
  };

  const latestRelease = (releaseId?: string) => {
    if (releaseId) return runtime.manager.getRelease(releaseId);
    const release = runtime.manager.listReleases().at(-1);
    if (!release) throw new Error('No release exists. Call receive_pull_request_merge first.');
    return release;
  };

  server.registerResource(
    'project-status',
    'project://status',
    {
      title: 'Simulated project status',
      description: 'Current version, repository health, and active releases.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(getProjectStatus(runtime.manager), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    'project-changelog',
    'project://changelog',
    {
      title: 'Project changelog',
      description: 'Simulated changes used by the release workflow.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: PROJECT_CHANGELOG }],
    }),
  );

  server.registerResource(
    'release',
    new ResourceTemplate('release://releases/{releaseId}', { list: undefined }),
    {
      title: 'Release state',
      description: 'Live structured state for one release; supports update subscriptions.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const release = runtime.manager.getRelease(String(variables.releaseId));
      return {
        contents: [
          { uri: uri.href, mimeType: 'application/json', text: JSON.stringify(release, null, 2) },
        ],
      };
    },
  );

  server.registerPrompt(
    'release_briefing',
    {
      title: 'Release briefing',
      description: 'Build a release-manager briefing without calling an LLM.',
      argsSchema: optionalReleaseIdInputSchema,
    },
    ({ releaseId }) => {
      const release = latestRelease(releaseId);
      return {
        description: `Briefing for ${release.id}`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Act as a release manager. Use the loaded release-management skill. Review ${release.id} from PR #${release.pullRequest.number}, inspect project://status and project://changelog, and continue only through the next safe workflow step. Never execute without explicit approval for the configured version. Current state: ${JSON.stringify(release)}`,
            },
          },
        ],
      };
    },
  );

  server.registerTool(
    'receive_pull_request_merge',
    {
      title: 'Receive pull request merge',
      description: 'Start the release scenario from a simulated pull-request merged event.',
      inputSchema: mergeInputSchema,
      outputSchema: releaseResultSchema,
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async (pullRequest: PullRequest) => {
      const release = runtime.manager.receiveMergedPullRequest(pullRequest);
      await publishRelease(release.id);
      return releaseResult(
        runtime,
        release,
        `Accepted PR #${pullRequest.number} and loaded the release-management skill.`,
      );
    },
  );

  server.registerTool(
    'get_release',
    {
      title: 'Get release state',
      description: 'Read one release and its protocol-relevant activity feed.',
      inputSchema: optionalReleaseIdInputSchema,
      outputSchema: releaseResultSchema,
      annotations: { readOnlyHint: true },
    },
    ({ releaseId }) => {
      const release = latestRelease(releaseId);
      return releaseResult(runtime, release, 'Release state loaded.');
    },
  );

  server.registerTool(
    'run_preflight_checks',
    {
      title: 'Run preflight checks',
      description:
        'Run asynchronous simulated checks with progress, cancellation, and Tasks fallback.',
      inputSchema: releaseIdInputSchema,
      outputSchema: releaseResultSchema,
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async ({ releaseId }, ctx) => {
      if (declaresTasksExtension(ctx)) {
        const task = await runtime.tasks.create(ctx, { ttlMs: 60 * 60 * 1000 });
        const handle = runtime.taskStore.handle(task.taskId);
        void (async () => {
          try {
            const release = await runtime.manager.runPreflightChecks(releaseId, {
              signal: handle.signal,
              onProgress: async ({ message }) => handle.status(message),
            });
            await publishRelease(releaseId);
            await handle.complete(releaseResult(runtime, release, 'All preflight checks passed.'));
          } catch (error) {
            await publishRelease(releaseId);
            await handle.complete(
              textError(error instanceof Error ? error.message : 'Preflight checks failed'),
            );
          }
        })();
        return task;
      }

      const release = await runtime.manager.runPreflightChecks(releaseId, {
        signal: ctx.mcpReq.signal,
        onProgress: (update) => reportProgress(ctx, update),
      });
      await publishRelease(releaseId);
      return releaseResult(runtime, release, 'All preflight checks passed.');
    },
  );

  server.registerTool(
    'configure_release',
    {
      title: 'Configure release',
      description: 'Direct fallback for clients that do not support multi-round elicitation.',
      inputSchema: releaseIdInputSchema.extend({ parameters: releaseParametersSchema }),
      outputSchema: releaseResultSchema,
    },
    async ({ releaseId, parameters }) => {
      const release = runtime.manager.configureRelease(releaseId, parameters);
      await publishRelease(releaseId);
      return releaseResult(
        runtime,
        release,
        'Release parameters saved; explicit approval is now required.',
      );
    },
  );

  server.registerTool(
    'approve_release',
    {
      title: 'Approve release',
      description: 'Record explicit human approval for the exact configured version.',
      inputSchema: releaseIdInputSchema.extend({
        approved: z.boolean(),
        approvedBy: z.string().min(1),
        version: z.string().min(1),
      }),
      outputSchema: releaseResultSchema,
    },
    async ({ releaseId, approved, approvedBy, version }) => {
      const release = runtime.manager.approveRelease(releaseId, { approved, approvedBy, version });
      await publishRelease(releaseId);
      return releaseResult(runtime, release, `Release ${version} approved by ${approvedBy}.`);
    },
  );

  server.registerTool(
    'prepare_release',
    {
      title: 'Prepare release interactively',
      description:
        'Collect release parameters and approval in two signed multi-round MCP requests.',
      inputSchema: releaseIdInputSchema,
      outputSchema: releaseResultSchema,
    },
    async ({ releaseId }, ctx): Promise<CallToolResult | InputRequiredResult> => {
      if (options.era === 'legacy' && options.statelessHttp) {
        return textError(
          'Legacy stateless HTTP cannot carry push elicitation. Use configure_release and approve_release directly, or use modern MCP / stdio for prepare_release.',
        );
      }
      const state = ctx.mcpReq.requestState<ReleaseRequestState>();
      if (state && releaseId !== state.releaseId) {
        return textError('Release ID does not match the signed multi-round request.');
      }

      if (state?.step === 'approval') {
        const approval = acceptedContent(
          ctx.mcpReq.inputResponses,
          'approval',
          approvalResponseSchema,
        );
        if (!approval) {
          if (ctx.mcpReq.inputResponses?.approval) {
            return textError('Approval was declined. The release was not executed.');
          }
          return inputRequired({
            inputRequests: {
              approval: inputRequired.elicit({
                message: `Approve ${state.parameters?.version ?? 'this release'}? Execution remains blocked until explicit approval.`,
                requestedSchema: approvalResponseSchema,
              }),
            },
            requestState: await runtime.requestState.mint(state),
          });
        }
        if (!state.parameters) return textError('Signed release parameters are missing.');
        if (!approval.approved)
          return textError('Explicit approval is required; nothing was executed.');
        const release = runtime.manager.approveRelease(releaseId, {
          approved: true,
          approvedBy: approval.approvedBy,
          version: state.parameters.version,
        });
        await publishRelease(releaseId);
        return releaseResult(
          runtime,
          release,
          `Release approved by ${approval.approvedBy}. Review and execute when ready.`,
        );
      }

      const parameters = acceptedContent(
        ctx.mcpReq.inputResponses,
        'parameters',
        releaseParametersSchema,
      );
      if (!parameters) {
        if (ctx.mcpReq.inputResponses?.parameters) {
          return textError('Release parameters were declined. No changes were made.');
        }
        return inputRequired({
          inputRequests: {
            parameters: inputRequired.elicit({
              message: 'Choose the release version, channel, and notes.',
              requestedSchema: releaseParametersSchema,
            }),
          },
          requestState: await runtime.requestState.mint({ step: 'parameters', releaseId }),
        });
      }

      runtime.manager.configureRelease(releaseId, parameters);
      await publishRelease(releaseId);
      return inputRequired({
        inputRequests: {
          approval: inputRequired.elicit({
            message: `Review ${parameters.version} (${parameters.channel}). Provide a named approver and explicitly approve; this round does not execute the release.`,
            requestedSchema: approvalResponseSchema,
          }),
        },
        requestState: await runtime.requestState.mint({ step: 'approval', releaseId, parameters }),
      });
    },
  );

  server.registerTool(
    'execute_release',
    {
      title: 'Execute simulated release',
      description: 'Execute only after matching explicit approval; emits release.completed.',
      inputSchema: releaseIdInputSchema,
      outputSchema: releaseResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ releaseId }, ctx) => {
      const release = await runtime.manager.executeRelease(releaseId, {
        signal: ctx.mcpReq.signal,
        onProgress: (update) => reportProgress(ctx, update),
      });
      await publishRelease(releaseId);
      if (!release.parameters || !release.completedAt) {
        throw new Error('Completed release is missing its output metadata');
      }
      await runtime.releaseCompleted.emit({
        data: {
          releaseId,
          version: release.parameters.version,
          channel: release.parameters.channel,
          completedAt: release.completedAt,
        },
      });
      return releaseResult(runtime, release, `Release ${release.parameters.version} completed.`);
    },
  );

  registerAppTool(
    server,
    'show_release_dashboard',
    {
      title: 'Release Dashboard',
      description:
        'Open the interactive release control panel; text output works without MCP Apps.',
      inputSchema: optionalReleaseIdInputSchema,
      outputSchema: releaseResultSchema,
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ['model', 'app'],
          entrypoints: [{ type: 'global' }],
        },
      },
    },
    async ({ releaseId }) => {
      const release = releaseId
        ? runtime.manager.getRelease(releaseId)
        : (runtime.manager.listReleases().at(-1) ??
          runtime.manager.receiveMergedPullRequest(DEFAULT_PULL_REQUEST));
      await publishRelease(release.id);
      return releaseResult(runtime, release, 'Interactive Release Dashboard ready.');
    },
  );

  registerAppResource(
    server,
    'Release Dashboard',
    APP_RESOURCE_URI,
    {
      description: 'A real interactive MCP App for the simulated release workflow.',
      _meta: { ui: { availableDisplayModes: ['inline', 'fullscreen'] } },
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: RESOURCE_MIME_TYPE,
          text: await readFile(runtime.appHtmlPath, 'utf8'),
          _meta: { ui: { availableDisplayModes: ['inline', 'fullscreen'] } },
        },
      ],
    }),
  );

  return server;
}
