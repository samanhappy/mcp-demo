import { setTimeout as delay } from 'node:timers/promises';

export type ReleaseStatus =
  | 'draft'
  | 'ready-for-checks'
  | 'checking'
  | 'awaiting-input'
  | 'awaiting-approval'
  | 'approved'
  | 'releasing'
  | 'released'
  | 'cancelled';

export interface PullRequest {
  number: number;
  title: string;
  author: string;
  mergeCommit: string;
  mergedAt: string;
}

export interface ReleaseParameters {
  version: string;
  channel: 'stable' | 'beta';
  notes: string;
}

export interface ReleaseApproval {
  approvedBy: string;
  approvedAt: string;
  version: string;
}

export interface ReleaseApprovalInput {
  approved: boolean;
  approvedBy: string;
  version: string;
}

export interface ReleaseCheck {
  name: string;
  status: 'pending' | 'running' | 'passed';
  detail: string;
}

export interface Release {
  id: string;
  pullRequest: PullRequest;
  skill: { name: string; uri: string; version: string };
  status: ReleaseStatus;
  checks: ReleaseCheck[];
  parameters?: ReleaseParameters;
  approval?: ReleaseApproval;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ReleaseEvent {
  sequence: number;
  type: string;
  releaseId: string;
  occurredAt: string;
  data: Record<string, unknown>;
}

export interface ReleaseManagerOptions {
  clock?: () => Date;
  delayMs?: number;
}

export interface ReleaseProgress {
  progress: number;
  total: number;
  message: string;
}

export interface ReleaseOperationOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ReleaseProgress) => void | Promise<void>;
}

export const DEFAULT_PULL_REQUEST: PullRequest = {
  number: 42,
  title: 'Add scenario-driven release workflow',
  author: 'octocat',
  mergeCommit: '8f42c0de',
  mergedAt: '2026-12-27T09:00:00.000Z',
};

export class ReleaseManager {
  readonly #releases = new Map<string, Release>();
  readonly #events: ReleaseEvent[] = [];
  readonly #clock: () => Date;
  readonly #delayMs: number;

  constructor(options: ReleaseManagerOptions = {}) {
    this.#clock = options.clock ?? (() => new Date());
    this.#delayMs = options.delayMs ?? 250;
  }

  receiveMergedPullRequest(input: PullRequest = DEFAULT_PULL_REQUEST): Release {
    const id = `release-${input.number}`;
    const existing = this.#releases.get(id);
    if (existing) return structuredClone(existing);

    const now = this.#clock().toISOString();
    const release: Release = {
      id: `release-${input.number}`,
      pullRequest: input,
      skill: {
        name: 'release-management',
        uri: 'skill://release-management/SKILL.md',
        version: '1.0.0',
      },
      status: 'ready-for-checks',
      checks: [],
      createdAt: now,
      updatedAt: now,
    };
    this.#releases.set(release.id, release);
    this.#record(release.id, 'pull-request.merged', { number: input.number, title: input.title });
    this.#record(release.id, 'skill.loaded', release.skill);
    return structuredClone(release);
  }

  async runPreflightChecks(id: string, options: ReleaseOperationOptions = {}): Promise<Release> {
    const release = this.#releases.get(id);
    if (!release) throw new Error(`Release not found: ${id}`);
    if (release.status !== 'ready-for-checks') {
      throw new Error(`Preflight requires ready-for-checks, received ${release.status}`);
    }

    release.status = 'checking';
    release.checks = ['Unit tests', 'Changelog', 'Artifact integrity'].map((name) => ({
      name,
      status: 'pending',
      detail: 'Waiting to run',
    }));
    this.#record(id, 'preflight.started', {});

    for (const [index, check] of release.checks.entries()) {
      check.status = 'running';
      check.detail = 'Running simulated check';
      await this.#wait(release, 'preflight', options.signal);
      check.status = 'passed';
      check.detail = 'Simulation passed';
      release.updatedAt = this.#clock().toISOString();
      await options.onProgress?.({
        progress: index + 1,
        total: release.checks.length,
        message: `${check.name} passed`,
      });
    }

    release.status = 'awaiting-input';
    release.updatedAt = this.#clock().toISOString();
    this.#record(id, 'preflight.completed', { passed: release.checks.length });
    return structuredClone(release);
  }

  configureRelease(id: string, parameters: ReleaseParameters): Release {
    const release = this.#releases.get(id);
    if (!release) throw new Error(`Release not found: ${id}`);
    if (release.status !== 'awaiting-input' && release.status !== 'awaiting-approval') {
      throw new Error(
        `Release parameters require preflight checks to pass (status: ${release.status})`,
      );
    }
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.exec(
      parameters.version,
    );
    if (!match) throw new Error('Release version must be a semantic version (for example, 0.2.0)');
    const current = [0, 1, 0];
    const candidate = match.slice(1, 4).map(Number);
    for (let index = 0; index < current.length; index += 1) {
      const left = candidate[index]!;
      const right = current[index]!;
      if (left > right) break;
      if (left < right || (index === current.length - 1 && left === right)) {
        throw new Error('Release version must be greater than 0.1.0');
      }
    }
    release.parameters = structuredClone(parameters);
    delete release.approval;
    release.status = 'awaiting-approval';
    release.updatedAt = this.#clock().toISOString();
    this.#record(id, 'release.configured', { ...parameters });
    return structuredClone(release);
  }

  approveRelease(id: string, approval: ReleaseApprovalInput): Release {
    const release = this.#releases.get(id);
    if (!release) throw new Error(`Release not found: ${id}`);
    if (release.status !== 'awaiting-approval' || !release.parameters) {
      throw new Error('Release approval requires configured release parameters');
    }
    if (!approval.approved) throw new Error('Explicit approval is required');
    if (!approval.approvedBy.trim()) throw new Error('An approver name is required');
    if (approval.version !== release.parameters.version) {
      throw new Error('Approval version does not match the configured release');
    }
    release.approval = {
      approvedBy: approval.approvedBy.trim(),
      approvedAt: this.#clock().toISOString(),
      version: approval.version,
    };
    release.status = 'approved';
    release.updatedAt = this.#clock().toISOString();
    this.#record(id, 'release.approved', { ...release.approval });
    return structuredClone(release);
  }

  async executeRelease(id: string, options: ReleaseOperationOptions = {}): Promise<Release> {
    const release = this.#releases.get(id);
    if (!release) throw new Error(`Release not found: ${id}`);
    if (release.status !== 'approved' || !release.approval || !release.parameters) {
      throw new Error('Release execution requires explicit approval');
    }

    release.status = 'releasing';
    release.updatedAt = this.#clock().toISOString();
    this.#record(id, 'release.started', { version: release.parameters.version });
    const stages = ['Build completed', 'Registry publish completed', 'Release announced'];
    for (const [index, message] of stages.entries()) {
      await this.#wait(release, 'release', options.signal);
      release.updatedAt = this.#clock().toISOString();
      await options.onProgress?.({ progress: index + 1, total: stages.length, message });
    }

    release.status = 'released';
    release.completedAt = this.#clock().toISOString();
    release.updatedAt = release.completedAt;
    this.#record(id, 'release.completed', {
      version: release.parameters.version,
      channel: release.parameters.channel,
    });
    return structuredClone(release);
  }

  getEvents(): ReleaseEvent[] {
    return structuredClone(this.#events);
  }

  async #wait(release: Release, operation: 'preflight' | 'release', signal?: AbortSignal) {
    try {
      await delay(this.#delayMs, undefined, signal ? { signal } : {});
    } catch (error) {
      release.status = 'cancelled';
      release.updatedAt = this.#clock().toISOString();
      this.#record(release.id, 'release.cancelled', { operation });
      throw error;
    }
  }

  #record(releaseId: string, type: string, data: Record<string, unknown>): ReleaseEvent {
    const event: ReleaseEvent = {
      sequence: this.#events.length + 1,
      type,
      releaseId,
      occurredAt: this.#clock().toISOString(),
      data: structuredClone(data),
    };
    this.#events.push(event);
    return event;
  }

  getRelease(id: string): Release {
    const release = this.#releases.get(id);
    if (!release) throw new Error(`Release not found: ${id}`);
    return structuredClone(release);
  }

  listReleases(): Release[] {
    return [...this.#releases.values()].map((release) => structuredClone(release));
  }
}
