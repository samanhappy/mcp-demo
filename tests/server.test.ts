import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createMcpServer } from '../src/server.js';
import { createSharedRuntime, type SharedRuntime } from '../src/protocol/runtime.js';

const runtimes: SharedRuntime[] = [];
const clients: Client[] = [];
const handlers: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(handlers.splice(0).map((handler) => handler.close()));
  runtimes.splice(0).forEach((runtime) => runtime.close());
});

async function connectInMemory() {
  const runtime = await createSharedRuntime({ delayMs: 0 });
  runtimes.push(runtime);
  const server = createMcpServer(runtime, { era: 'legacy' });
  const client = new Client(
    { name: 'mcp-demo-test-client', version: '0.1.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  clients.push(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { runtime, server, client };
}

describe('MCP Demo server', () => {
  it('discovers the release workflow tools and resources', async () => {
    const { client } = await connectInMemory();

    const tools = await client.listTools();
    const resources = await client.listResources();

    assert.ok(tools.tools.some((tool) => tool.name === 'receive_pull_request_merge'));
    assert.ok(tools.tools.some((tool) => tool.name === 'prepare_release'));
    assert.ok(resources.resources.some((resource) => resource.uri === 'project://status'));
  });

  it('runs the complete modern release workflow with real MCP extensions', async () => {
    const runtime = await createSharedRuntime({ delayMs: 0 });
    runtimes.push(runtime);
    const tasks = new TasksClientExtension();
    const events = new EventsClientExtension({ pollIntervalFloorMs: 1 });
    const client = new Client(
      { name: 'mcp-demo-workflow-test', version: '0.1.0' },
      {
        versionNegotiation: { mode: 'auto' },
        capabilities: { elicitation: { form: {} } },
        extensions: [tasks, events],
      },
    );
    clients.push(client);
    client.setRequestHandler('elicitation/create', async (request) => {
      const properties = (
        request.params as { requestedSchema: { properties?: Record<string, unknown> } }
      ).requestedSchema.properties;
      if (properties?.version) {
        return {
          action: 'accept',
          content: {
            version: '0.2.0',
            channel: 'stable',
            notes: 'Protocol integration test release',
          },
        };
      }
      return { action: 'accept', content: { approved: true, approvedBy: 'integration-test' } };
    });
    const handler = createMcpHandler((context) =>
      createMcpServer(runtime, {
        era: context.era,
        statelessHttp: true,
        publishResourceUpdated: (uri) => handler.notify.resourceUpdated(uri),
      }),
    );
    handlers.push(handler);
    const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), 'modern');

    const merged = await client.callTool({ name: 'receive_pull_request_merge', arguments: {} });
    const mergedRelease = (merged.structuredContent as { release: { id: string; status: string } })
      .release;
    assert.equal(mergedRelease.status, 'ready-for-checks');

    const status = await client.readResource({ uri: 'project://status' });
    const changelog = await client.readResource({ uri: 'project://changelog' });
    assert.match(
      String(status.contents[0] && 'text' in status.contents[0] ? status.contents[0].text : ''),
      /Atlas Web/,
    );
    assert.match(
      String(
        changelog.contents[0] && 'text' in changelog.contents[0] ? changelog.contents[0].text : '',
      ),
      /#42/,
    );
    const prompt = await client.getPrompt({
      name: 'release_briefing',
      arguments: { releaseId: mergedRelease.id },
    });
    assert.equal(prompt.messages[0]?.role, 'user');

    const skills = new SkillsClient(client);
    const skillList = await skills.list();
    const skill = skillList.skills.find((entry) => entry.frontmatter.name === 'release-management');
    assert.ok(skill);
    const manifest = await skills.read(skill);
    assert.match(manifest.text ?? '', /Never execute before preflight checks pass/);
    const checklist = await skills.read(skill, 'references/release-checklist.md');
    assert.equal(checklist.verified, true);

    let notifyUpdated: (() => void) | undefined;
    const resourceUpdated = new Promise<void>((resolve) => {
      notifyUpdated = resolve;
    });
    client.setNotificationHandler('notifications/resources/updated', () => notifyUpdated?.());
    const listening = await client.listen({
      resourceSubscriptions: [`release://releases/${mergedRelease.id}`],
    });

    const started = await tasks.callTool({
      name: 'run_preflight_checks',
      arguments: { releaseId: mergedRelease.id },
    });
    assert.equal(started.kind, 'task');
    if (started.kind !== 'task') throw new Error('Expected a task result');
    const task = await tasks.waitFor(started.task.taskId, { pollIntervalMs: 1 });
    assert.equal(task.status, 'completed');
    await resourceUpdated;
    const checked = await client.readResource({
      uri: `release://releases/${mergedRelease.id}`,
    });
    assert.match(
      String(checked.contents[0] && 'text' in checked.contents[0] ? checked.contents[0].text : ''),
      /awaiting-input/,
    );
    await listening.close();

    const prepared = await client.callTool({
      name: 'prepare_release',
      arguments: { releaseId: mergedRelease.id },
    });
    assert.equal(
      (prepared.structuredContent as { release: { status: string } }).release.status,
      'approved',
    );

    const subscription = await events.subscribe<{
      releaseId: string;
      version: string;
      channel: string;
      completedAt: string;
    }>({ name: 'release.completed', delivery: 'poll' });
    const iterator = subscription[Symbol.asyncIterator]();
    const nextEvent = iterator.next();
    const progress: number[] = [];
    const executed = await client.callTool(
      { name: 'execute_release', arguments: { releaseId: mergedRelease.id } },
      { onprogress: (update) => progress.push(update.progress) },
    );
    assert.equal(
      (executed.structuredContent as { release: { status: string } }).release.status,
      'released',
    );
    assert.deepEqual(progress, [1, 2, 3]);
    const event = await nextEvent;
    assert.equal(event.done, false);
    if (!event.done) {
      assert.equal(event.value.name, 'release.completed');
      assert.equal(event.value.data.version, '0.2.0');
    }
    await subscription.cancel();
  });

  it('keeps the workflow usable for legacy clients with elicitation and resource subscriptions', async () => {
    const runtime = await createSharedRuntime({ delayMs: 0 });
    runtimes.push(runtime);
    const client = new Client(
      { name: 'mcp-demo-legacy-test', version: '0.1.0' },
      { capabilities: { elicitation: { form: {} } } },
    );
    clients.push(client);
    client.setRequestHandler('elicitation/create', async (request) => {
      const properties = (
        request.params as { requestedSchema: { properties?: Record<string, unknown> } }
      ).requestedSchema.properties;
      if (properties?.version) {
        return {
          action: 'accept',
          content: { version: '0.3.0', channel: 'beta', notes: 'Legacy compatibility release' },
        };
      }
      return { action: 'accept', content: { approved: true, approvedBy: 'legacy-test' } };
    });
    const server = createMcpServer(runtime, { era: 'legacy' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    assert.equal(client.getProtocolEra(), 'legacy');

    const merged = await client.callTool({ name: 'receive_pull_request_merge', arguments: {} });
    const releaseId = (merged.structuredContent as { release: { id: string } }).release.id;
    const checked = await client.callTool({
      name: 'run_preflight_checks',
      arguments: { releaseId },
    });
    assert.equal(
      (checked.structuredContent as { release: { status: string } }).release.status,
      'awaiting-input',
    );

    let resolveUpdate: (() => void) | undefined;
    const updated = new Promise<void>((resolve) => {
      resolveUpdate = resolve;
    });
    client.setNotificationHandler('notifications/resources/updated', () => resolveUpdate?.());
    await client.subscribeResource({ uri: `release://releases/${releaseId}` });
    const prepared = await client.callTool({ name: 'prepare_release', arguments: { releaseId } });
    assert.equal(
      (prepared.structuredContent as { release: { status: string } }).release.status,
      'approved',
    );
    await updated;
    const executed = await client.callTool({ name: 'execute_release', arguments: { releaseId } });
    assert.equal(
      (executed.structuredContent as { release: { status: string } }).release.status,
      'released',
    );
  });

  it('degrades to direct tools for legacy stateless HTTP without elicitation', async () => {
    const runtime = await createSharedRuntime({ delayMs: 0 });
    runtimes.push(runtime);
    const client = new Client(
      { name: 'mcp-demo-legacy-http-test', version: '0.1.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    clients.push(client);
    const handler = createMcpHandler((context) =>
      createMcpServer(runtime, { era: context.era, statelessHttp: true }),
    );
    handlers.push(handler);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
      }),
    );
    assert.equal(client.getProtocolEra(), 'legacy');
    const merged = await client.callTool({ name: 'receive_pull_request_merge', arguments: {} });
    const releaseId = (merged.structuredContent as { release: { id: string } }).release.id;
    await client.callTool({ name: 'run_preflight_checks', arguments: { releaseId } });

    const interactive = await client.callTool({
      name: 'prepare_release',
      arguments: { releaseId },
    });
    assert.equal(interactive.isError, true);
    assert.match(
      interactive.content.map((item) => (item.type === 'text' ? item.text : '')).join(''),
      /Use configure_release and approve_release directly/,
    );

    await client.callTool({
      name: 'configure_release',
      arguments: {
        releaseId,
        parameters: { version: '0.2.0', channel: 'stable', notes: 'Legacy HTTP fallback' },
      },
    });
    await client.callTool({
      name: 'approve_release',
      arguments: { releaseId, approved: true, approvedBy: 'legacy-http', version: '0.2.0' },
    });
    const executed = await client.callTool({ name: 'execute_release', arguments: { releaseId } });
    assert.equal(
      (executed.structuredContent as { release: { status: string } }).release.status,
      'released',
    );
  });

  it('cancels an in-flight tool request and preserves the cancelled release state', async () => {
    const runtime = await createSharedRuntime({ delayMs: 30 });
    runtimes.push(runtime);
    const client = new Client(
      { name: 'mcp-demo-cancellation-test', version: '0.1.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    clients.push(client);
    const handler = createMcpHandler((context) => createMcpServer(runtime, { era: context.era }));
    handlers.push(handler);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
      }),
    );
    const merged = await client.callTool({ name: 'receive_pull_request_merge', arguments: {} });
    const releaseId = (merged.structuredContent as { release: { id: string } }).release.id;
    const controller = new AbortController();

    await assert.rejects(
      client.callTool(
        { name: 'run_preflight_checks', arguments: { releaseId } },
        { signal: controller.signal, onprogress: () => controller.abort() },
      ),
      /AbortError/,
    );
    const current = await client.callTool({ name: 'get_release', arguments: { releaseId } });
    assert.equal(
      (current.structuredContent as { release: { status: string } }).release.status,
      'cancelled',
    );
  });

  it('rejects a continuation redirected to a different release', async () => {
    const runtime = await createSharedRuntime({ delayMs: 0 });
    runtimes.push(runtime);
    const client = new Client(
      { name: 'mcp-demo-request-state-test', version: '0.1.0' },
      {
        versionNegotiation: { mode: 'auto' },
        capabilities: { elicitation: { form: {} } },
      },
    );
    clients.push(client);
    const handler = createMcpHandler((context) => createMcpServer(runtime, { era: context.era }));
    handlers.push(handler);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
      }),
    );
    const merged = await client.callTool({ name: 'receive_pull_request_merge', arguments: {} });
    const releaseId = (merged.structuredContent as { release: { id: string } }).release.id;
    await client.callTool({
      name: 'receive_pull_request_merge',
      arguments: { number: 43 },
    });
    await client.callTool({ name: 'run_preflight_checks', arguments: { releaseId } });

    const first = (await client.callTool(
      { name: 'prepare_release', arguments: { releaseId } },
      { allowInputRequired: true },
    )) as unknown as { resultType: string; requestState: string };
    assert.equal(first.resultType, 'input_required');
    const second = (await client.callTool(
      {
        name: 'prepare_release',
        arguments: { releaseId },
        inputResponses: {
          parameters: {
            action: 'accept',
            content: { version: '0.2.0', channel: 'stable', notes: 'Signed state test' },
          },
        },
        requestState: first.requestState,
      } as Parameters<Client['callTool']>[0],
      { allowInputRequired: true },
    )) as unknown as { resultType: string; requestState: string };
    assert.equal(second.resultType, 'input_required');

    const redirected = await client.callTool(
      {
        name: 'prepare_release',
        arguments: { releaseId: 'release-43' },
        inputResponses: {
          approval: { action: 'accept', content: { approved: true, approvedBy: 'attacker' } },
        },
        requestState: second.requestState,
      } as Parameters<Client['callTool']>[0],
      { allowInputRequired: true },
    );
    assert.equal(redirected.isError, true);
    assert.match(
      redirected.content.map((item) => (item.type === 'text' ? item.text : '')).join(''),
      /does not match the signed/,
    );
    assert.equal(runtime.manager.getRelease(releaseId).status, 'awaiting-approval');
    assert.equal(runtime.manager.getRelease('release-43').status, 'ready-for-checks');
  });
});
