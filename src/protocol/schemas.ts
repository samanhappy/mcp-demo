import * as z from 'zod/v4';

export const pullRequestSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1),
  author: z.string().min(1),
  mergeCommit: z.string().min(7),
  mergedAt: z.iso.datetime(),
});

export const releaseParametersSchema = z.object({
  version: z.string().min(1),
  channel: z.enum(['stable', 'beta']),
  notes: z.string().min(1).max(2_000),
});

export const approvalResponseSchema = z.object({
  approved: z.boolean(),
  approvedBy: z.string().min(1),
});

export const releaseSchema = z.object({
  id: z.string(),
  pullRequest: pullRequestSchema,
  skill: z.object({ name: z.string(), uri: z.string(), version: z.string() }),
  status: z.enum([
    'draft',
    'ready-for-checks',
    'checking',
    'awaiting-input',
    'awaiting-approval',
    'approved',
    'releasing',
    'released',
    'cancelled',
  ]),
  checks: z.array(
    z.object({
      name: z.string(),
      status: z.enum(['pending', 'running', 'passed']),
      detail: z.string(),
    }),
  ),
  parameters: releaseParametersSchema.optional(),
  approval: z
    .object({ approvedBy: z.string(), approvedAt: z.string(), version: z.string() })
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
});

export const releaseEventSchema = z.object({
  sequence: z.number().int(),
  type: z.string(),
  releaseId: z.string(),
  occurredAt: z.string(),
  data: z.record(z.string(), z.unknown()),
});

export const releaseResultSchema = z.object({
  message: z.string(),
  dashboardUri: z.string(),
  release: releaseSchema,
  activity: z.array(releaseEventSchema),
});

export const releaseCompletedPayloadSchema = z.object({
  releaseId: z.string(),
  version: z.string(),
  channel: z.enum(['stable', 'beta']),
  completedAt: z.string(),
});
