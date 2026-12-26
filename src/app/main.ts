import { App, LATEST_PROTOCOL_VERSION, PostMessageTransport } from '@modelcontextprotocol/ext-apps';
import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type McpSubscription,
  type Progress,
  type ReadResourceResult,
  type RequestOptions,
} from '@modelcontextprotocol/client';
import {
  EventsClientExtension,
  type EventSubscription,
} from '@modelcontextprotocol/client/ext/events';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import './style.css';

const MCP_ENDPOINT: string =
  import.meta.env.VITE_MCP_ENDPOINT ??
  (window.location.protocol === 'http:' || window.location.protocol === 'https:'
    ? new URL('/mcp', window.location.origin).href
    : 'http://localhost:3000/mcp');
const DEFAULT_NOTES =
  'Scenario-driven release workflow with preflight verification and an interactive MCP dashboard.';

type ReleaseStatus =
  | 'draft'
  | 'ready-for-checks'
  | 'checking'
  | 'awaiting-input'
  | 'awaiting-approval'
  | 'approved'
  | 'releasing'
  | 'released'
  | 'cancelled';

interface ReleaseCheck {
  name: string;
  status: 'pending' | 'running' | 'passed';
  detail: string;
}

interface Release {
  id: string;
  pullRequest: {
    number: number;
    title: string;
    author: string;
    mergeCommit: string;
    mergedAt: string;
  };
  skill: { name: string; uri: string; version: string };
  status: ReleaseStatus;
  checks: ReleaseCheck[];
  parameters?: { version: string; channel: 'stable' | 'beta'; notes: string };
  approval?: { approvedBy: string; approvedAt: string; version: string };
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

interface ReleaseEvent {
  sequence: number;
  type: string;
  releaseId: string;
  occurredAt: string;
  data: Record<string, unknown>;
}

interface ReleasePayload {
  message: string;
  dashboardUri: string;
  release: Release;
  activity: ReleaseEvent[];
}

interface ProjectStatus {
  name: string;
  repository: string;
  currentVersion: string;
  defaultBranch: string;
  health: string;
  openPullRequests: number;
  activeReleases: number;
}

interface OperationOptions extends RequestOptions {
  onStatus?: (message: string) => void;
}

interface McpConnection {
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<CallToolResult>;
  preflight(releaseId: string, options?: OperationOptions): Promise<CallToolResult>;
  readResource(uri: string): Promise<ReadResourceResult>;
  close(): Promise<void>;
}

class HostConnection implements McpConnection {
  constructor(readonly app: App) {}

  callTool(name: string, args: Record<string, unknown>, options?: RequestOptions) {
    return this.app.callServerTool({ name, arguments: args }, options);
  }

  preflight(releaseId: string, options?: OperationOptions) {
    const requestOptions = { ...options };
    delete requestOptions.onStatus;
    return this.callTool('run_preflight_checks', { releaseId }, requestOptions);
  }

  readResource(uri: string) {
    return this.app.readServerResource({ uri });
  }

  async close() {
    await this.app.close();
  }
}

class StandaloneConnection implements McpConnection {
  readonly tasks = new TasksClientExtension();
  readonly events = new EventsClientExtension({ pollIntervalFloorMs: 100 });
  readonly client: Client;
  lastPreflightKind: 'task' | 'direct' | null = null;
  resourceStatus = 'Not subscribed';
  eventsStatus = 'Not subscribed';
  private resourceSubscription: McpSubscription | undefined;
  private eventSubscription: EventSubscription<{ releaseId: string }> | undefined;
  private subscribedReleaseId: string | null = null;
  private pendingReleaseId: string | null = null;

  constructor(onResourceUpdated: (uri: string) => void) {
    this.client = new Client(
      { name: 'atlas-release-browser', version: '1.0.0' },
      {
        versionNegotiation: { mode: 'auto' },
        extensions: [this.tasks, this.events],
      },
    );
    this.client.setNotificationHandler('notifications/resources/updated', (params) => {
      const uri = (params as { uri?: unknown }).uri;
      if (typeof uri === 'string') onResourceUpdated(uri);
    });
  }

  async connect() {
    const transport = new StreamableHTTPClientTransport(new URL(MCP_ENDPOINT));
    await this.client.connect(transport, { timeout: 10_000 });
  }

  callTool(name: string, args: Record<string, unknown>, options?: RequestOptions) {
    return this.client.callTool({ name, arguments: args }, options);
  }

  async preflight(releaseId: string, options?: OperationOptions): Promise<CallToolResult> {
    const { onStatus, ...requestOptions } = options ?? {};
    const outcome = await this.tasks.callTool(
      { name: 'run_preflight_checks', arguments: { releaseId } },
      requestOptions,
    );
    if (outcome.kind === 'result') {
      this.lastPreflightKind = 'direct';
      return outcome.result;
    }

    this.lastPreflightKind = 'task';
    const terminal = await this.tasks.waitFor(outcome.task.taskId, {
      onUpdate: (task) => {
        if (task.statusMessage) onStatus?.(task.statusMessage);
      },
    });
    if (terminal.status === 'completed') return terminal.result as CallToolResult;
    if (terminal.status === 'failed') throw new Error(terminal.error.message);
    throw new Error(terminal.statusMessage ?? `Preflight task was ${terminal.status}.`);
  }

  readResource(uri: string) {
    return this.client.readResource({ uri }, { cacheMode: 'bypass' });
  }

  async subscribeToRelease(releaseId: string) {
    if (this.subscribedReleaseId === releaseId || this.pendingReleaseId === releaseId) return;
    this.pendingReleaseId = releaseId;
    try {
      if (this.resourceSubscription) await this.resourceSubscription.close();
      this.resourceSubscription = undefined;
      if (this.client.getProtocolEra() === 'modern') {
        this.resourceSubscription = await this.client.listen({
          resourceSubscriptions: [`release://releases/${releaseId}`],
        });
        this.resourceStatus = 'Listening';
      } else if (this.client.getServerCapabilities()?.resources?.subscribe) {
        await this.client.subscribeResource({ uri: `release://releases/${releaseId}` });
        this.resourceStatus = 'Subscribed';
      } else {
        this.resourceStatus = 'Manual refresh';
      }
      this.subscribedReleaseId = releaseId;
    } catch (error) {
      this.resourceStatus = 'Manual refresh';
      console.warn('Resource subscription unavailable; use Refresh to poll release state.', error);
    } finally {
      this.pendingReleaseId = null;
      renderCapabilities();
    }
  }

  async startEvents(onCompleted: (releaseId: string) => Promise<void>) {
    if (!this.events.supported || this.eventSubscription) return;
    try {
      const subscription = await this.events.subscribe<{ releaseId: string }>({
        name: 'release.completed',
        delivery: 'poll',
      });
      this.eventSubscription = subscription;
      this.eventsStatus = `Polling · ${subscription.deliveryMode}`;
      void this.consumeEvents(subscription, onCompleted);
    } catch (error) {
      this.eventsStatus = 'Tool results';
      console.warn(
        'Events subscription unavailable; release results still refresh normally.',
        error,
      );
    } finally {
      renderCapabilities();
    }
  }

  private async consumeEvents(
    subscription: EventSubscription<{ releaseId: string }>,
    onCompleted: (releaseId: string) => Promise<void>,
  ) {
    try {
      for await (const event of subscription) {
        if (typeof event.data.releaseId === 'string') await onCompleted(event.data.releaseId);
      }
    } catch (error) {
      this.eventsStatus = 'Tool results';
      console.warn('Events delivery ended; release results still refresh normally.', error);
      renderCapabilities();
    }
  }

  async close() {
    await this.eventSubscription?.cancel();
    await this.resourceSubscription?.close();
    await this.client.close();
  }
}

const state: {
  connection: McpConnection | null;
  host: HostConnection | null;
  standalone: StandaloneConnection | null;
  release: Release | null;
  activity: ReleaseEvent[];
  project: ProjectStatus | null;
  changelog: string;
  busy: string | null;
  activeOperation: 'preflight' | 'execute' | null;
  progress: { value: number; total: number; message: string; indeterminate: boolean };
  hostReleaseId: string | null;
  formReleaseKey: string | null;
} = {
  connection: null,
  host: null,
  standalone: null,
  release: null,
  activity: [],
  project: null,
  changelog: '',
  busy: null,
  activeOperation: null,
  progress: { value: 0, total: 0, message: '', indeterminate: true },
  hostReleaseId: null,
  formReleaseKey: null,
};

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing dashboard element #${id}`);
  return element as T;
}

const ui = {
  connectionBadge: byId('connection-badge'),
  connectionLabel: byId('connection-label'),
  refreshButton: byId<HTMLButtonElement>('refresh-button'),
  receiveButton: byId<HTMLButtonElement>('receive-button'),
  repositoryName: byId('repository-name'),
  prTitle: byId('pr-title'),
  prNumber: byId('pr-number'),
  prAuthor: byId('pr-author'),
  prCommit: byId('pr-commit'),
  prMergedAt: byId('pr-merged-at'),
  releaseStatus: byId('release-status'),
  releaseId: byId('release-id'),
  releaseUpdated: byId('release-updated'),
  snapshotVersion: byId('snapshot-version'),
  snapshotChannel: byId('snapshot-channel'),
  projectHealth: byId('project-health'),
  notice: byId('notice'),
  noticeTitle: byId('notice-title'),
  noticeMessage: byId('notice-message'),
  busyLabel: byId('busy-label'),
  preflightButton: byId<HTMLButtonElement>('preflight-button'),
  preflightButtonLabel: byId('preflight-button-label'),
  preflightProgress: byId('preflight-progress'),
  preflightProgressLabel: byId('preflight-progress-label'),
  preflightProgressValue: byId('preflight-progress-value'),
  preflightProgressBar: byId('preflight-progress-bar'),
  configurationForm: byId<HTMLFormElement>('configuration-form'),
  versionInput: byId<HTMLInputElement>('version-input'),
  notesInput: byId<HTMLTextAreaElement>('notes-input'),
  currentVersion: byId('current-version'),
  configureButton: byId<HTMLButtonElement>('configure-button'),
  configureButtonLabel: byId('configure-button-label'),
  approvalForm: byId<HTMLFormElement>('approval-form'),
  approverInput: byId<HTMLInputElement>('approver-input'),
  approvalCheckbox: byId<HTMLInputElement>('approval-checkbox'),
  approvalCheckboxDetail: byId('approval-checkbox-detail'),
  approvalReceipt: byId('approval-receipt'),
  approvalReceiptTitle: byId('approval-receipt-title'),
  approvalReceiptDetail: byId('approval-receipt-detail'),
  approveButton: byId<HTMLButtonElement>('approve-button'),
  executePanel: byId('execute-panel'),
  executeDescription: byId('execute-description'),
  executeVersion: byId('execute-version'),
  executeChannel: byId('execute-channel'),
  executeApprover: byId('execute-approver'),
  executeButton: byId<HTMLButtonElement>('execute-button'),
  executeButtonLabel: byId('execute-button-label'),
  executeHint: byId('execute-hint'),
  executeProgress: byId('execute-progress'),
  executeProgressLabel: byId('execute-progress-label'),
  executeProgressValue: byId('execute-progress-value'),
  executeProgressBar: byId('execute-progress-bar'),
  activityCount: byId('activity-count'),
  activityFeed: byId('activity-feed'),
  projectName: byId('project-name'),
  projectBranch: byId('project-branch'),
  projectOpenPrs: byId('project-open-prs'),
  projectActiveReleases: byId('project-active-releases'),
  skillName: byId('skill-name'),
  skillVersion: byId('skill-version'),
  changelogContent: byId('changelog-content'),
  endpointLabel: byId('endpoint-label'),
  capabilityTransport: byId('capability-transport'),
  capabilityProtocol: byId('capability-protocol'),
  capabilityTasks: byId('capability-tasks'),
  capabilityEvents: byId('capability-events'),
};

const workflowSteps = [...document.querySelectorAll<HTMLLIElement>('[data-step]')];
const checkRows = [...document.querySelectorAll<HTMLLIElement>('[data-check]')];
const channelInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="channel"]')];

const STATUS_LABELS: Record<ReleaseStatus, string> = {
  draft: 'Draft',
  'ready-for-checks': 'Ready for checks',
  checking: 'Checking',
  'awaiting-input': 'Needs configuration',
  'awaiting-approval': 'Awaiting approval',
  approved: 'Approved',
  releasing: 'Releasing',
  released: 'Released',
  cancelled: 'Cancelled',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRelease(value: unknown): Release {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.status !== 'string') {
    throw new Error('The MCP tool returned an invalid release payload.');
  }
  if (!Array.isArray(value.checks) || !isRecord(value.pullRequest)) {
    throw new Error('The MCP release payload is missing its pull request or checks.');
  }
  return value as unknown as Release;
}

function toolError(result: CallToolResult): string {
  const text = result.content
    .filter((block) => block.type === 'text')
    .map((block) => ('text' in block ? block.text : ''))
    .join('\n');
  return text || 'The MCP tool reported an error.';
}

function parseReleaseResult(result: CallToolResult): ReleasePayload {
  if (result.isError) throw new Error(toolError(result));
  const content: unknown = result.structuredContent;
  if (!isRecord(content) || !isRecord(content.release)) {
    throw new Error('The MCP tool did not return structured release content.');
  }
  return {
    message: typeof content.message === 'string' ? content.message : 'Release state updated.',
    dashboardUri: typeof content.dashboardUri === 'string' ? content.dashboardUri : '',
    release: parseRelease(content.release),
    activity: Array.isArray(content.activity) ? (content.activity as ReleaseEvent[]) : [],
  };
}

function resourceText(result: ReadResourceResult): string {
  const content = result.contents[0];
  if (!content || !('text' in content) || typeof content.text !== 'string') {
    throw new Error('The MCP resource did not return text content.');
  }
  return content.text;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDate(value: string, includeDate = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    ...(includeDate ? { month: 'short', day: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    ...(includeDate ? {} : { second: '2-digit' }),
  }).format(date);
}

function setNotice(tone: 'info' | 'success' | 'error', title: string, message: string) {
  ui.notice.dataset.tone = tone;
  ui.noticeTitle.textContent = title;
  ui.noticeMessage.textContent = message;
}

function applyPayload(payload: ReleasePayload) {
  state.release = payload.release;
  state.activity = payload.activity;
  render();
  void state.standalone?.subscribeToRelease(payload.release.id);
}

async function refreshRelease() {
  if (!state.connection) return;
  const args = state.release ? { releaseId: state.release.id } : {};
  const result = await state.connection.callTool('get_release', args);
  applyPayload(parseReleaseResult(result));
}

async function refreshReleaseFromResource(uri: string) {
  const release = state.release;
  const connection = state.connection;
  if (!release || !connection || uri !== `release://releases/${release.id}`) return;
  try {
    const result = await connection.readResource(uri);
    const freshRelease = parseRelease(JSON.parse(resourceText(result)));
    if (state.release?.id !== freshRelease.id) return;
    state.release = freshRelease;
    render();
    await refreshRelease();
  } catch (error) {
    console.warn('Could not refresh the updated release resource.', error);
  }
}

async function refreshResources() {
  if (!state.connection) return;
  const [projectResult, changelogResult] = await Promise.allSettled([
    state.connection.readResource('project://status'),
    state.connection.readResource('project://changelog'),
  ]);
  const failures: string[] = [];
  if (projectResult.status === 'fulfilled') {
    try {
      state.project = JSON.parse(resourceText(projectResult.value)) as ProjectStatus;
    } catch (error) {
      failures.push(errorMessage(error));
    }
  } else {
    failures.push(errorMessage(projectResult.reason));
  }
  if (changelogResult.status === 'fulfilled') {
    try {
      state.changelog = resourceText(changelogResult.value);
    } catch (error) {
      failures.push(errorMessage(error));
    }
  } else {
    failures.push(errorMessage(changelogResult.reason));
  }
  render();
  if (failures.length) throw new Error(failures[0]);
}

async function loadInitialRelease() {
  if (!state.connection || state.release) return;
  if (state.host) {
    const args = state.hostReleaseId ? { releaseId: state.hostReleaseId } : {};
    const result = await state.host.callTool('show_release_dashboard', args);
    applyPayload(parseReleaseResult(result));
    return;
  }

  try {
    await refreshRelease();
  } catch {
    const result = await state.connection.callTool('receive_pull_request_merge', {});
    applyPayload(parseReleaseResult(result));
  }
}

async function connectHost() {
  const app = new App(
    { name: 'atlas-release-dashboard', version: '1.0.0' },
    {},
    { autoResize: true, webMcpBridge: false, strict: true },
  );
  app.addEventListener('toolinput', (params) => {
    const releaseId = params.arguments?.releaseId;
    if (typeof releaseId === 'string') state.hostReleaseId = releaseId;
  });
  app.addEventListener('toolresult', (params) => {
    try {
      applyPayload(parseReleaseResult(params));
    } catch (error) {
      setNotice('error', 'The host returned a tool error', errorMessage(error));
    }
  });
  app.addEventListener('toolcancelled', (params) => {
    setNotice('info', 'Tool call cancelled', params.reason ?? 'The host cancelled the tool call.');
  });
  app.onteardown = () => ({});

  await app.connect(new PostMessageTransport(window.parent, window.parent), { timeout: 10_000 });
  state.host = new HostConnection(app);
  state.connection = state.host;
  const hostInfo = app.getHostVersion();
  ui.connectionLabel.textContent = hostInfo
    ? `MCP App · ${hostInfo.name}`
    : 'MCP App · Host connected';
}

async function connectStandalone() {
  const standalone = new StandaloneConnection((uri) => void refreshReleaseFromResource(uri));
  state.standalone = standalone;
  await standalone.connect();
  state.connection = standalone;
  ui.connectionLabel.textContent = 'Browser client · MCP connected';
  ui.endpointLabel.textContent = MCP_ENDPOINT;
}

function renderCapabilities() {
  if (state.host) {
    ui.capabilityTransport.textContent = 'Host postMessage';
    ui.capabilityProtocol.textContent = `Apps ${LATEST_PROTOCOL_VERSION}`;
    ui.capabilityTasks.textContent = 'Direct tool call';
    ui.capabilityEvents.textContent = 'Host tool results';
    return;
  }
  if (state.standalone) {
    const era = state.standalone.client.getProtocolEra();
    ui.capabilityTransport.textContent = 'Streamable HTTP';
    ui.capabilityProtocol.textContent = era ? `${era} · auto` : 'Auto negotiation';
    ui.capabilityTasks.textContent = state.standalone.lastPreflightKind
      ? state.standalone.lastPreflightKind === 'task'
        ? 'Tasks polling'
        : 'Direct fallback'
      : era === 'modern'
        ? 'Extension ready'
        : 'Direct fallback';
    ui.capabilityEvents.textContent = state.standalone.eventsStatus;
    return;
  }
  ui.capabilityTransport.textContent = 'Connection failed';
  ui.capabilityProtocol.textContent = 'Not negotiated';
  ui.capabilityTasks.textContent = 'Unavailable';
  ui.capabilityEvents.textContent = 'Unavailable';
}

function renderProgress() {
  const progress = state.progress;
  const percentage = progress.total > 0 ? (progress.value / progress.total) * 100 : 0;
  const progressValue =
    progress.total > 0 ? `${progress.value} / ${progress.total}` : 'In progress';

  const showPreflight =
    state.activeOperation === 'preflight' || state.release?.status === 'checking';
  ui.preflightProgress.hidden = !showPreflight;
  ui.preflightProgress.dataset.indeterminate = String(progress.indeterminate);
  ui.preflightProgressLabel.textContent = progress.message || 'Running preflight checks';
  ui.preflightProgressValue.textContent = progressValue;
  ui.preflightProgressBar.style.width = `${percentage}%`;

  const showExecute = state.activeOperation === 'execute' || state.release?.status === 'releasing';
  ui.executeProgress.hidden = !showExecute;
  ui.executeProgress.dataset.indeterminate = String(progress.indeterminate);
  ui.executeProgressLabel.textContent = progress.message || 'Executing release';
  ui.executeProgressValue.textContent = progressValue;
  ui.executeProgressBar.style.width = `${percentage}%`;
}

function renderWorkflow() {
  const status = state.release?.status;
  const rank: Partial<Record<ReleaseStatus, number>> = {
    'ready-for-checks': 1,
    checking: 1,
    'awaiting-input': 2,
    'awaiting-approval': 3,
    approved: 4,
    releasing: 4,
    released: 5,
  };
  const currentRank = status ? (rank[status] ?? 1) : 0;
  workflowSteps.forEach((step, index) => {
    const stepState = !state.release
      ? index === 0
        ? 'current'
        : 'upcoming'
      : status === 'released' || index < currentRank
        ? 'done'
        : index === currentRank
          ? 'current'
          : 'upcoming';
    step.dataset.state = stepState;
    if (stepState === 'current') step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  });
}

function activityTitle(type: string): string {
  const titles: Record<string, string> = {
    'pull-request.merged': 'Pull request merged',
    'skill.loaded': 'Release skill loaded',
    'preflight.started': 'Preflight started',
    'preflight.completed': 'Preflight completed',
    'release.configured': 'Release configured',
    'release.approved': 'Explicit approval recorded',
    'release.started': 'Release execution started',
    'release.completed': 'Release completed',
    'release.cancelled': 'Operation cancelled',
  };
  return titles[type] ?? type.replaceAll('.', ' · ');
}

function activityDetail(event: ReleaseEvent): string {
  const value = (key: string) => {
    const item = event.data[key];
    return typeof item === 'string' || typeof item === 'number' ? String(item) : null;
  };
  switch (event.type) {
    case 'pull-request.merged':
      return `#${value('number') ?? '—'} · ${value('title') ?? 'Merged revision accepted'}`;
    case 'skill.loaded':
      return `${value('name') ?? 'release-management'} · v${value('version') ?? '1.0.0'}`;
    case 'preflight.started':
      return 'Unit tests, changelog, and artifact integrity queued.';
    case 'preflight.completed':
      return `${value('passed') ?? 'All'} checks passed; configuration unlocked.`;
    case 'release.configured':
      return `${value('version') ?? 'Version'} · ${value('channel') ?? 'channel'} channel`;
    case 'release.approved':
      return `${value('approvedBy') ?? 'Named approver'} approved ${value('version') ?? 'this version'}.`;
    case 'release.started':
      return `Build and publish started for ${value('version') ?? 'the release'}.`;
    case 'release.completed':
      return `${value('version') ?? 'Release'} published to ${value('channel') ?? 'the selected channel'}.`;
    case 'release.cancelled':
      return `${value('operation') ?? 'Release'} operation was cancelled.`;
    default: {
      const entries = Object.entries(event.data);
      if (!entries.length) return event.releaseId;
      return entries
        .map(([key, item]) => `${key}: ${typeof item === 'string' ? item : JSON.stringify(item)}`)
        .join(' · ')
        .slice(0, 180);
    }
  }
}

function renderActivity() {
  const events = [...state.activity].sort((a, b) => b.sequence - a.sequence).slice(0, 30);
  ui.activityCount.textContent = `${state.activity.length} ${state.activity.length === 1 ? 'event' : 'events'}`;
  if (!events.length) {
    const empty = document.createElement('li');
    empty.className = 'activity-empty';
    const pulse = document.createElement('span');
    pulse.className = 'empty-pulse';
    const title = document.createElement('strong');
    title.textContent = 'No activity yet';
    const detail = document.createElement('p');
    detail.textContent = 'Real release events will appear here after the merged PR is received.';
    empty.append(pulse, title, detail);
    ui.activityFeed.replaceChildren(empty);
    return;
  }

  const rows = events.map((event) => {
    const row = document.createElement('li');
    row.className = 'activity-item';
    row.dataset.event = event.type;
    const dot = document.createElement('span');
    dot.className = 'activity-dot';
    const content = document.createElement('div');
    const heading = document.createElement('div');
    heading.className = 'activity-heading';
    const title = document.createElement('strong');
    title.textContent = activityTitle(event.type);
    const time = document.createElement('time');
    time.dateTime = event.occurredAt;
    time.title = new Date(event.occurredAt).toLocaleString();
    time.textContent = formatDate(event.occurredAt);
    heading.append(title, time);
    const detail = document.createElement('p');
    detail.textContent = activityDetail(event);
    content.append(heading, detail);
    row.append(dot, content);
    return row;
  });
  ui.activityFeed.replaceChildren(...rows);
}

function renderActions() {
  const release = state.release;
  const busy = state.busy !== null;
  const disconnected = !state.connection;
  ui.refreshButton.disabled = busy || disconnected;
  ui.receiveButton.hidden = release !== null;
  ui.receiveButton.disabled = busy || disconnected;
  ui.preflightButton.disabled = busy || disconnected || release?.status !== 'ready-for-checks';
  ui.preflightButtonLabel.textContent =
    release?.status === 'checking'
      ? 'Checks running'
      : release &&
          ['awaiting-input', 'awaiting-approval', 'approved', 'releasing', 'released'].includes(
            release.status,
          )
        ? 'Checks passed'
        : 'Run checks';

  const canConfigure =
    release?.status === 'awaiting-input' || release?.status === 'awaiting-approval';
  const configurationDisabled = busy || disconnected || !canConfigure;
  ui.versionInput.disabled = configurationDisabled;
  ui.notesInput.disabled = configurationDisabled;
  channelInputs.forEach((input) => {
    input.disabled = configurationDisabled;
  });
  ui.configureButton.disabled = configurationDisabled;
  ui.configureButtonLabel.textContent =
    release?.status === 'awaiting-approval' ? 'Update configuration' : 'Save configuration';

  const canApprove = release?.status === 'awaiting-approval' && Boolean(release.parameters);
  const approvalDisabled = busy || disconnected || !canApprove;
  ui.approverInput.disabled = approvalDisabled;
  ui.approvalCheckbox.disabled = approvalDisabled;
  ui.approveButton.disabled =
    approvalDisabled || !ui.approverInput.value.trim() || !ui.approvalCheckbox.checked;

  ui.executeButton.disabled = busy || disconnected || release?.status !== 'approved';
  ui.executeButtonLabel.textContent =
    release?.status === 'releasing'
      ? 'Release in progress'
      : release?.status === 'released'
        ? 'Release completed'
        : 'Execute release';
  ui.busyLabel.hidden = !busy;
}

function render() {
  const release = state.release;
  const project = state.project;
  ui.repositoryName.textContent = project?.repository ?? 'example/atlas-web';
  ui.prTitle.textContent = release?.pullRequest.title ?? 'Waiting for a merged pull request';
  ui.prNumber.textContent = release ? `PR #${release.pullRequest.number}` : 'PR —';
  ui.prAuthor.textContent = release
    ? `Merged by ${release.pullRequest.author}`
    : 'No author loaded';
  ui.prCommit.textContent = release?.pullRequest.mergeCommit ?? '-------';
  ui.prMergedAt.textContent = release
    ? formatDate(release.pullRequest.mergedAt, true)
    : 'Not merged';
  ui.releaseStatus.textContent = release ? STATUS_LABELS[release.status] : 'Not started';
  ui.releaseStatus.dataset.status = release?.status ?? 'draft';
  ui.releaseId.textContent = release?.id ?? 'No active release';
  ui.releaseUpdated.textContent = release
    ? `Server state updated ${formatDate(release.updatedAt, true)}`
    : 'Connect to load the latest server state.';
  ui.snapshotVersion.textContent = release?.parameters?.version ?? '—';
  ui.snapshotChannel.textContent = release?.parameters?.channel ?? '—';
  ui.projectHealth.textContent = project
    ? `${project.health === 'healthy' ? 'Healthy project' : project.health} · ${project.name}`
    : 'Project health pending';
  ui.currentVersion.textContent = project?.currentVersion ?? '0.1.0';

  for (const row of checkRows) {
    const name = row.dataset.check;
    const check = release?.checks.find((candidate) => candidate.name === name);
    const status = check?.status ?? 'pending';
    row.dataset.status = status;
    const detail = row.querySelector('p');
    const label = row.querySelector('.check-label');
    if (detail) detail.textContent = check?.detail ?? 'Waiting for preflight';
    if (label) label.textContent = status;
  }

  const formKey = release ? `${release.id}:${release.updatedAt}` : 'empty';
  if (state.formReleaseKey !== formKey) {
    state.formReleaseKey = formKey;
    ui.versionInput.value = release?.parameters?.version ?? '0.2.0';
    ui.notesInput.value = release?.parameters?.notes ?? DEFAULT_NOTES;
    const channel = release?.parameters?.channel ?? 'stable';
    channelInputs.forEach((input) => {
      input.checked = input.value === channel;
    });
    ui.approverInput.value = release?.approval?.approvedBy ?? '';
    ui.approvalCheckbox.checked = false;
  }

  if (release?.parameters) {
    ui.approvalCheckboxDetail.textContent = `${release.parameters.version} · ${release.parameters.channel} channel · I reviewed the configuration and release notes.`;
  } else {
    ui.approvalCheckboxDetail.textContent = 'Configure a release to enable approval.';
  }
  ui.approvalReceipt.hidden = !release?.approval;
  if (release?.approval) {
    ui.approvalReceiptTitle.textContent = `${release.approval.version} approved by ${release.approval.approvedBy}`;
    ui.approvalReceiptDetail.textContent = `Recorded by the MCP server ${formatDate(release.approval.approvedAt, true)}.`;
  }

  ui.executePanel.dataset.status = release?.status ?? 'draft';
  ui.executeVersion.textContent = release?.parameters?.version ?? '—';
  ui.executeChannel.textContent = release?.parameters?.channel ?? '—';
  ui.executeApprover.textContent = release?.approval?.approvedBy ?? '—';
  if (release?.status === 'released') {
    ui.executeDescription.textContent = `${release.parameters?.version ?? 'The release'} completed successfully${release.completedAt ? ` at ${formatDate(release.completedAt, true)}` : ''}.`;
    ui.executeHint.textContent = 'Published through the simulated MCP workflow';
  } else if (release?.status === 'approved') {
    ui.executeDescription.textContent =
      'Approval is recorded. Build, publish, and announce this release when ready.';
    ui.executeHint.textContent = 'Approved and ready for server execution';
  } else {
    ui.executeDescription.textContent =
      'Execution unlocks only after the MCP server records explicit approval.';
    ui.executeHint.textContent = 'Approval gate enforced by the server';
  }

  ui.activityFeed.setAttribute('aria-busy', String(state.busy === 'Refreshing'));
  ui.projectName.textContent = project?.name ?? 'Atlas Web';
  ui.projectBranch.textContent = project?.defaultBranch ?? 'main';
  ui.projectOpenPrs.textContent = project ? String(project.openPullRequests) : '—';
  ui.projectActiveReleases.textContent = project ? String(project.activeReleases) : '—';
  ui.skillName.textContent = release?.skill.name ?? 'release-management';
  ui.skillVersion.textContent = release ? `Skill v${release.skill.version}` : 'Skill v1.0.0';
  ui.skillName.title = release?.skill.uri ?? '';
  ui.changelogContent.textContent = state.changelog || 'Loading project://changelog through MCP…';

  renderWorkflow();
  renderActivity();
  renderActions();
  renderProgress();
  renderCapabilities();
}

async function runReleaseAction(
  label: string,
  workingMessage: string,
  operation: 'preflight' | 'execute' | null,
  action: () => Promise<CallToolResult>,
  successLabel = label,
) {
  if (!state.connection || state.busy) return;
  state.busy = label;
  state.activeOperation = operation;
  state.progress = { value: 0, total: 0, message: workingMessage, indeterminate: true };
  setNotice('info', label, workingMessage);
  render();
  try {
    const result = await action();
    const payload = parseReleaseResult(result);
    applyPayload(payload);
    await refreshRelease();
    setNotice('success', successLabel, payload.message);
  } catch (error) {
    setNotice('error', `${label} failed`, errorMessage(error));
    try {
      await refreshRelease();
    } catch (refreshError) {
      console.warn('Could not refresh release state after the error.', refreshError);
    }
  } finally {
    state.busy = null;
    state.activeOperation = null;
    state.progress = { value: 0, total: 0, message: '', indeterminate: true };
    render();
  }
}

function updateProgress(progress: Progress) {
  state.progress = {
    value: progress.progress,
    total: progress.total ?? 0,
    message: progress.message ?? state.progress.message,
    indeterminate: progress.total === undefined,
  };
  renderProgress();
}

ui.receiveButton.addEventListener('click', () => {
  void runReleaseAction(
    'Receiving merged pull request',
    'Sending the merge event through MCP…',
    null,
    () => {
      if (!state.connection) throw new Error('MCP is not connected.');
      return state.connection.callTool('receive_pull_request_merge', {});
    },
    'Merged pull request received',
  );
});

ui.refreshButton.addEventListener('click', async () => {
  if (!state.connection || state.busy) return;
  state.busy = 'Refreshing';
  setNotice('info', 'Refreshing MCP state', 'Reading the latest release and project resources…');
  render();
  try {
    await Promise.all([refreshRelease(), refreshResources()]);
    setNotice('success', 'Dashboard refreshed', 'Release state and project resources are current.');
  } catch (error) {
    setNotice('error', 'Refresh failed', errorMessage(error));
  } finally {
    state.busy = null;
    render();
  }
});

ui.preflightButton.addEventListener('click', () => {
  const releaseId = state.release?.id;
  if (!releaseId || !state.connection) return;
  const connection = state.connection;
  void runReleaseAction(
    'Running preflight checks',
    'Starting asynchronous verification…',
    'preflight',
    () =>
      connection.preflight(releaseId, {
        onprogress: updateProgress,
        resetTimeoutOnProgress: true,
        onStatus: (message) => {
          state.progress.message = message;
          state.progress.indeterminate = true;
          renderProgress();
        },
      }),
    'Preflight checks passed',
  );
});

ui.configurationForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const releaseId = state.release?.id;
  if (!releaseId || !state.connection || !ui.configurationForm.reportValidity()) return;
  const connection = state.connection;
  const channel = channelInputs.find((input) => input.checked)?.value;
  if (channel !== 'stable' && channel !== 'beta') return;
  const parameters = {
    version: ui.versionInput.value.trim(),
    channel,
    notes: ui.notesInput.value.trim(),
  };
  void runReleaseAction(
    'Configuring release',
    'Saving release parameters through configure_release…',
    null,
    () => connection.callTool('configure_release', { releaseId, parameters }),
    'Release configured',
  );
});

ui.approverInput.addEventListener('input', renderActions);
ui.approvalCheckbox.addEventListener('change', renderActions);
ui.approvalForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const release = state.release;
  if (!release?.parameters || !state.connection || !ui.approvalForm.reportValidity()) return;
  if (!ui.approvalCheckbox.checked) {
    setNotice(
      'error',
      'Explicit approval required',
      'Select the approval checkbox before continuing.',
    );
    return;
  }
  const connection = state.connection;
  const approvedBy = ui.approverInput.value.trim();
  const version = release.parameters.version;
  void runReleaseAction(
    'Recording approval',
    'Sending named, explicit approval through approve_release…',
    null,
    () =>
      connection.callTool('approve_release', {
        releaseId: release.id,
        approved: true,
        approvedBy,
        version,
      }),
    'Explicit approval recorded',
  );
});

ui.executeButton.addEventListener('click', () => {
  const releaseId = state.release?.id;
  if (!releaseId || !state.connection || state.release?.status !== 'approved') return;
  const connection = state.connection;
  void runReleaseAction(
    'Executing release',
    'Building, publishing, and announcing through MCP…',
    'execute',
    () =>
      connection.callTool(
        'execute_release',
        { releaseId },
        { onprogress: updateProgress, resetTimeoutOnProgress: true },
      ),
    'Release completed',
  );
});

async function bootstrap() {
  ui.connectionBadge.dataset.state = 'connecting';
  render();
  try {
    if (window.parent !== window) await connectHost();
    else await connectStandalone();
    ui.connectionBadge.dataset.state = 'connected';
    renderCapabilities();
    await loadInitialRelease();
    await state.standalone?.startEvents(async (releaseId) => {
      if (state.release?.id === releaseId) {
        await refreshRelease();
        setNotice(
          'success',
          'Release completed',
          'A release.completed event arrived through MCP Events.',
        );
      }
    });
    try {
      await refreshResources();
    } catch (error) {
      setNotice('error', 'Connected with a resource warning', errorMessage(error));
      return;
    }
    if (state.release) {
      setNotice(
        'success',
        'MCP workspace ready',
        `${state.release.id} loaded from real server state.`,
      );
    }
  } catch (error) {
    ui.connectionBadge.dataset.state = 'error';
    ui.connectionLabel.textContent = 'MCP connection failed';
    setNotice(
      'error',
      'Could not initialize the MCP dashboard',
      `${errorMessage(error)} Start the demo server at ${MCP_ENDPOINT}, then reload this view.`,
    );
    renderCapabilities();
  } finally {
    render();
  }
}

window.addEventListener('beforeunload', () => {
  void state.connection?.close();
});

void bootstrap();
