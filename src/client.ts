import { resolve } from 'node:path';
import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from '@modelcontextprotocol/client';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Release, ReleaseEvent } from './domain/release-manager.js';

interface ReleaseResult {
  message: string;
  dashboardUri: string;
  release: Release;
  activity: ReleaseEvent[];
}

const scenarios = [
  'workflow',
  'discovery',
  'skills',
  'tasks',
  'events',
  'subscriptions',
  'cancellation',
  'legacy',
] as const;
type Scenario = (typeof scenarios)[number];

const scenarioArgument = process.argv.slice(2).find((argument) => !argument.startsWith('--'));
const scenario = (scenarioArgument ?? 'workflow') as Scenario;
if (!scenarios.includes(scenario)) {
  console.error(`Choose one scenario: ${scenarios.join(', ')}`);
  process.exit(1);
}
const useStdio = process.argv.includes('--stdio');
const legacy = scenario === 'legacy';
const urlArgument = process.argv.indexOf('--url');
const url = urlArgument >= 0 ? process.argv[urlArgument + 1] : 'http://localhost:3000/mcp';
if (!url) throw new Error('--url requires an MCP endpoint');
const endpoint: string = url;

const tasks =
  !legacy && (scenario === 'workflow' || scenario === 'tasks')
    ? new TasksClientExtension()
    : undefined;
const events =
  !legacy && (scenario === 'workflow' || scenario === 'events')
    ? new EventsClientExtension({ pollIntervalFloorMs: 20 })
    : undefined;
const extensions = [tasks, events].filter((extension) => extension !== undefined);
const client = new Client(
  { name: `mcp-demo-${scenario}-client`, version: '0.1.0' },
  {
    versionNegotiation: { mode: legacy ? 'legacy' : 'auto' },
    capabilities: { elicitation: { form: {} } },
    extensions,
  },
);

client.setRequestHandler('elicitation/create', async (request) => {
  const properties = (
    request.params as { requestedSchema: { properties?: Record<string, unknown> } }
  ).requestedSchema.properties;
  if (properties?.version) {
    console.log('  MCP requested release parameters; the scripted operator responds.');
    return {
      action: 'accept',
      content: {
        version: '0.2.0',
        channel: 'stable',
        notes: 'A scenario-driven MCP demonstration release.',
      },
    };
  }
  console.log('  MCP requested explicit approval; the scripted operator approves 0.2.0.');
  return { action: 'accept', content: { approved: true, approvedBy: 'demo-operator' } };
});

function resultOf(result: CallToolResult): ReleaseResult {
  if (result.isError) {
    const message = result.content
      .map((item) => (item.type === 'text' ? item.text : ''))
      .filter(Boolean)
      .join('\n');
    throw new Error(message || 'The MCP tool returned an error.');
  }
  return result.structuredContent as ReleaseResult;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ReleaseResult> {
  console.log(`→ ${name}`);
  const result = resultOf(await client.callTool({ name, arguments: args }));
  console.log(`  ${result.message} [${result.release.status}]`);
  return result;
}

async function merge(): Promise<string> {
  const number = scenario === 'workflow' ? 42 : 100 + scenarios.indexOf(scenario);
  return (await call('receive_pull_request_merge', { number })).release.id;
}

async function directPreflight(releaseId: string): Promise<void> {
  await call('run_preflight_checks', { releaseId });
}

async function configureAndApprove(releaseId: string): Promise<void> {
  await call('configure_release', {
    releaseId,
    parameters: {
      version: '0.2.0',
      channel: 'stable',
      notes: 'A scenario-driven MCP demonstration release.',
    },
  });
  await call('approve_release', {
    releaseId,
    approved: true,
    approvedBy: 'demo-operator',
    version: '0.2.0',
  });
}

async function run(): Promise<void> {
  const transport = useStdio
    ? new StdioClientTransport({
        command: process.execPath,
        args: [
          resolve('node_modules/tsx/dist/cli.mjs'),
          resolve('src/index.ts'),
          '--transport',
          'stdio',
        ],
        stderr: 'inherit',
      })
    : new StreamableHTTPClientTransport(new URL(endpoint));
  await client.connect(transport);
  console.log(
    `Connected using ${client.getProtocolEra()} MCP over ${useStdio ? 'stdio' : 'HTTP'}.\n`,
  );

  if (scenario === 'discovery') {
    const [tools, resources, prompts] = await Promise.all([
      client.listTools(),
      client.listResources(),
      client.listPrompts(),
    ]);
    console.log('Tools:', tools.tools.map((tool) => tool.name).join(', '));
    console.log('Resources:', resources.resources.map((resource) => resource.uri).join(', '));
    console.log('Prompts:', prompts.prompts.map((prompt) => prompt.name).join(', '));
    const project = await client.readResource({ uri: 'project://status' });
    console.log('Project resource:', project.contents[0]);
    return;
  }

  if (scenario === 'skills') {
    const skills = new SkillsClient(client);
    const listed = await skills.list();
    const skill = listed.skills.find((entry) => entry.frontmatter.name === 'release-management');
    if (!skill) throw new Error('The release-management Skill was not discovered.');
    console.log('Discovered Skill:', skill.frontmatter);
    console.log((await skills.read(skill)).text);
    const checklist = await skills.read(skill, 'references/release-checklist.md');
    console.log(checklist.text);
    console.log(`Secondary Skill file integrity verified: ${checklist.verified === true}`);
    return;
  }

  const releaseId = await merge();

  if (scenario === 'tasks') {
    if (!tasks) throw new Error('Tasks require a modern MCP connection.');
    const started = await tasks.callTool({
      name: 'run_preflight_checks',
      arguments: { releaseId },
    });
    if (started.kind !== 'task') throw new Error('The server did not return a Task.');
    console.log(`  Task ${started.task.taskId} accepted; polling for completion.`);
    const task = await tasks.waitFor(started.task.taskId, { pollIntervalMs: 50 });
    console.log('  Final Task:', task);
    return;
  }

  if (scenario === 'subscriptions') {
    let notify: (() => void) | undefined;
    const updated = new Promise<void>((resolveUpdate) => {
      notify = resolveUpdate;
    });
    client.setNotificationHandler('notifications/resources/updated', (notification) => {
      console.log('  Resource update notification:', notification.params);
      notify?.();
    });
    const listening = await client.listen({
      resourceSubscriptions: [`release://releases/${releaseId}`],
    });
    await directPreflight(releaseId);
    await updated;
    console.log(
      '  Live resource:',
      await client.readResource({ uri: `release://releases/${releaseId}` }),
    );
    await listening.close();
    return;
  }

  if (scenario === 'cancellation') {
    const controller = new AbortController();
    try {
      await client.callTool(
        { name: 'run_preflight_checks', arguments: { releaseId } },
        {
          signal: controller.signal,
          onprogress: (progress) => {
            console.log(`  Progress ${progress.progress}/${progress.total}; cancelling now.`);
            controller.abort();
          },
        },
      );
    } catch (error) {
      console.log(
        `  Request cancelled as expected: ${error instanceof Error ? error.name : 'error'}`,
      );
    }
    const current = await call('get_release', { releaseId });
    if (current.release.status !== 'cancelled') {
      throw new Error(`Expected cancelled release, received ${current.release.status}`);
    }
    return;
  }

  if (scenario === 'events') {
    await directPreflight(releaseId);
    await configureAndApprove(releaseId);
    if (!events) throw new Error('Events require a modern MCP connection.');
    const subscription = await events.subscribe({ name: 'release.completed', delivery: 'poll' });
    const iterator = subscription[Symbol.asyncIterator]();
    const next = iterator.next();
    await call('execute_release', { releaseId });
    console.log('  Received MCP Event:', await next);
    await subscription.cancel();
    return;
  }

  let listening: { close: () => Promise<void> } | undefined;
  if (!legacy) {
    client.setNotificationHandler('notifications/resources/updated', (notification) => {
      console.log('  Resource changed:', notification.params);
    });
    listening = await client.listen({
      resourceSubscriptions: [`release://releases/${releaseId}`],
    });
  } else {
    await client.subscribeResource({ uri: `release://releases/${releaseId}` });
  }

  if (legacy) {
    await directPreflight(releaseId);
  } else {
    if (!tasks) throw new Error('Tasks require a modern MCP connection.');
    const started = await tasks.callTool({
      name: 'run_preflight_checks',
      arguments: { releaseId },
    });
    if (started.kind !== 'task') throw new Error('The server did not return a Task.');
    console.log(`  Preflight Task ${started.task.taskId} accepted.`);
    console.log('  Task result:', await tasks.waitFor(started.task.taskId, { pollIntervalMs: 50 }));
  }

  if (legacy && !useStdio) {
    console.log('  Legacy stateless HTTP uses direct tools instead of push elicitation.');
    await configureAndApprove(releaseId);
  } else {
    await call('prepare_release', { releaseId });
  }
  if (!legacy && events) {
    const subscription = await events.subscribe({ name: 'release.completed', delivery: 'poll' });
    const iterator = subscription[Symbol.asyncIterator]();
    const next = iterator.next();
    await client.callTool(
      { name: 'execute_release', arguments: { releaseId } },
      { onprogress: (progress) => console.log(`  Release progress: ${progress.message}`) },
    );
    console.log('  Release Event:', await next);
    await subscription.cancel();
  } else {
    await call('execute_release', { releaseId });
  }
  await listening?.close();
  console.log('\nWorkflow complete. The release executed only after explicit approval.');
}

try {
  await run();
} finally {
  await client.close();
}
