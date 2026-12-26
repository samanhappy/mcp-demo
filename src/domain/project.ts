import type { ReleaseManager } from './release-manager.js';

export const PROJECT_CHANGELOG = `# Changelog

## Unreleased

### Added
- Scenario-driven release workflow from merged pull request to announcement (#42).
- Structured preflight checks and an interactive release dashboard.

### Changed
- Release notes now require an explicit channel and a named approver.

### Fixed
- Duplicate merge events no longer reset an in-progress release.
`;

export function getProjectStatus(manager: ReleaseManager) {
  const releases = manager.listReleases();
  return {
    name: 'Atlas Web',
    repository: 'example/atlas-web',
    currentVersion: '0.1.0',
    defaultBranch: 'main',
    health: 'healthy',
    openPullRequests: 3,
    activeReleases: releases.filter((release) => release.status !== 'released').length,
    latestRelease: releases.at(-1) ?? null,
    note: 'All project data is simulated; MCP protocol exchanges are real.',
  };
}
