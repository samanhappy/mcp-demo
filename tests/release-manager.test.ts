import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ReleaseManager } from '../src/domain/release-manager.js';

const clock = () => new Date('2026-12-27T10:00:00.000Z');

const pullRequest = {
  number: 42,
  title: 'Add scenario-driven release workflow',
  author: 'octocat',
  mergeCommit: '8f42c0de',
  mergedAt: '2026-12-27T09:59:00.000Z',
};

describe('ReleaseManager', () => {
  it('accepts a merged pull request and loads the release skill', () => {
    const manager = new ReleaseManager({ clock, delayMs: 0 });

    const release = manager.receiveMergedPullRequest(pullRequest);

    assert.equal(release.status, 'ready-for-checks');
    assert.equal(release.pullRequest.number, 42);
    assert.deepEqual(release.skill, {
      name: 'release-management',
      uri: 'skill://release-management/SKILL.md',
      version: '1.0.0',
    });
    assert.equal(manager.getEvents()[0]?.type, 'pull-request.merged');
    assert.equal(manager.getEvents()[1]?.type, 'skill.loaded');
  });

  it('runs asynchronous preflight checks with progress and a completion event', async () => {
    const manager = new ReleaseManager({ clock, delayMs: 0 });
    const release = manager.receiveMergedPullRequest(pullRequest);
    const progress: number[] = [];

    const checked = await manager.runPreflightChecks(release.id, {
      onProgress: (update) => progress.push(update.progress),
    });

    assert.equal(checked.status, 'awaiting-input');
    assert.deepEqual(progress, [1, 2, 3]);
    assert.deepEqual(
      checked.checks.map((check) => check.status),
      ['passed', 'passed', 'passed'],
    );
    assert.equal(manager.getEvents().at(-1)?.type, 'preflight.completed');
  });

  it('collects release parameters and explicit matching approval', async () => {
    const manager = new ReleaseManager({ clock, delayMs: 0 });
    const release = manager.receiveMergedPullRequest(pullRequest);
    await manager.runPreflightChecks(release.id);

    const configured = manager.configureRelease(release.id, {
      version: '0.2.0',
      channel: 'beta',
      notes: 'First public workflow demo',
    });
    const approved = manager.approveRelease(release.id, {
      approved: true,
      approvedBy: 'samanhappy',
      version: '0.2.0',
    });

    assert.equal(configured.status, 'awaiting-approval');
    assert.equal(approved.status, 'approved');
    assert.deepEqual(approved.approval, {
      approvedBy: 'samanhappy',
      approvedAt: '2026-12-27T10:00:00.000Z',
      version: '0.2.0',
    });
  });

  it('never executes a release without explicit approval', async () => {
    const manager = new ReleaseManager({ clock, delayMs: 0 });
    const release = manager.receiveMergedPullRequest(pullRequest);
    await manager.runPreflightChecks(release.id);
    manager.configureRelease(release.id, {
      version: '0.2.0',
      channel: 'stable',
      notes: 'Requires a human decision',
    });

    await assert.rejects(manager.executeRelease(release.id), /approval/i);
    assert.equal(manager.getRelease(release.id).status, 'awaiting-approval');
  });

  it('executes an approved release and emits a release completed event', async () => {
    const manager = new ReleaseManager({ clock, delayMs: 0 });
    const release = manager.receiveMergedPullRequest(pullRequest);
    await manager.runPreflightChecks(release.id);
    manager.configureRelease(release.id, {
      version: '0.2.0',
      channel: 'stable',
      notes: 'First public workflow demo',
    });
    manager.approveRelease(release.id, {
      approved: true,
      approvedBy: 'samanhappy',
      version: '0.2.0',
    });
    const progress: string[] = [];

    const completed = await manager.executeRelease(release.id, {
      onProgress: (update) => progress.push(update.message),
    });

    assert.equal(completed.status, 'released');
    assert.equal(completed.completedAt, '2026-12-27T10:00:00.000Z');
    assert.deepEqual(progress, [
      'Build completed',
      'Registry publish completed',
      'Release announced',
    ]);
    const event = manager.getEvents().at(-1);
    assert.equal(event?.type, 'release.completed');
    assert.deepEqual(event?.data, { version: '0.2.0', channel: 'stable' });
  });

  it('honors cancellation during a long-running operation', async () => {
    const manager = new ReleaseManager({ clock, delayMs: 20 });
    const release = manager.receiveMergedPullRequest(pullRequest);
    const controller = new AbortController();

    const operation = manager.runPreflightChecks(release.id, {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    });

    await assert.rejects(operation, { name: 'AbortError' });
    assert.equal(manager.getRelease(release.id).status, 'cancelled');
    assert.equal(manager.getEvents().at(-1)?.type, 'release.cancelled');
  });

  it('validates release parameters before asking for approval', async () => {
    const manager = new ReleaseManager({ clock, delayMs: 0 });
    const release = manager.receiveMergedPullRequest(pullRequest);
    await manager.runPreflightChecks(release.id);

    assert.throws(
      () =>
        manager.configureRelease(release.id, {
          version: 'next',
          channel: 'stable',
          notes: 'Invalid version',
        }),
      /semantic version/i,
    );
    assert.throws(
      () =>
        manager.configureRelease(release.id, {
          version: '0.1.0',
          channel: 'stable',
          notes: 'No version bump',
        }),
      /greater than 0\.1\.0/i,
    );
  });

  it('does not reset an active release when the merge event is delivered twice', async () => {
    const manager = new ReleaseManager({ clock, delayMs: 0 });
    const release = manager.receiveMergedPullRequest(pullRequest);
    await manager.runPreflightChecks(release.id);
    const eventCount = manager.getEvents().length;

    const duplicate = manager.receiveMergedPullRequest(pullRequest);

    assert.equal(duplicate.status, 'awaiting-input');
    assert.equal(manager.getEvents().length, eventCount);
  });
});
