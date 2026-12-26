import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestStateCodec, type McpRequestContext } from '@modelcontextprotocol/server';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import type * as z from 'zod/v4';
import { ReleaseManager } from '../domain/release-manager.js';
import { releaseCompletedPayloadSchema, type releaseParametersSchema } from './schemas.js';

export const APP_RESOURCE_URI = 'ui://release/dashboard.html';
export const releaseResourceUri = (releaseId: string) => `release://releases/${releaseId}`;

// Both src/protocol and dist/protocol are two levels below the project root.
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

export type ReleaseRequestState = {
  step: 'parameters' | 'approval';
  releaseId: string;
  parameters?: z.infer<typeof releaseParametersSchema>;
};

export interface SharedRuntime {
  manager: ReleaseManager;
  tasks: TasksExtension;
  taskStore: InMemoryTaskStore;
  events: EventsExtension;
  releaseCompleted: {
    emit: (input: { data: z.infer<typeof releaseCompletedPayloadSchema> }) => Promise<unknown>;
  };
  skills: SkillCatalog;
  requestState: ReturnType<typeof createRequestStateCodec<ReleaseRequestState>>;
  appHtmlPath: string;
  close: () => void;
}

export async function createSharedRuntime(
  options: { delayMs?: number } = {},
): Promise<SharedRuntime> {
  const manager = new ReleaseManager({
    delayMs: options.delayMs ?? Number(process.env.DEMO_DELAY_MS ?? 350),
  });
  const taskStore = new InMemoryTaskStore();
  const tasks = new TasksExtension(taskStore, { defaultPollIntervalMs: 50 });
  const events = new EventsExtension({ checkIntervalMs: 50, defaultNextPollMs: 50 });
  const releaseCompleted = events.registerEvent('release.completed', {
    emitOnly: true,
    description: 'A simulated software release finished after explicit human approval.',
    payloadSchema: releaseCompletedPayloadSchema,
  });
  const skills = await loadSkills(resolve(projectRoot, 'skills'));
  const requestState = createRequestStateCodec<ReleaseRequestState>({
    key: crypto.getRandomValues(new Uint8Array(32)),
    ttlSeconds: 600,
  });

  return {
    manager,
    tasks,
    taskStore,
    events,
    releaseCompleted,
    skills,
    requestState,
    appHtmlPath: resolve(projectRoot, 'dist/app/index.html'),
    close() {
      taskStore.close();
    },
  };
}

export type ServerRequestEra = Pick<McpRequestContext, 'era'>;
