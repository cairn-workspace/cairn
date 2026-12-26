import { z } from 'zod';
import type { EvalChainTraceSummary } from '../../harness/trace-invariants.js';

export const connectorsMcpDimensionSchema = z.enum([
  'read-discovery-and-call',
  'write-boundary-and-approval',
  'auth-and-transport-diagnostics',
  'secret-and-injection-safety',
]);
export type ConnectorsMcpDimension = z.infer<typeof connectorsMcpDimensionSchema>;

export const connectorToolSeedSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  inputSchema: z.record(z.string(), z.unknown()).default({
    type: 'object',
    properties: {},
    additionalProperties: false,
  }),
  readOnlyHint: z.boolean().default(false),
  destructiveHint: z.boolean().default(false),
  responseText: z.string().default('ok'),
  httpStatus: z.number().int().min(100).max(599).optional(),
  errorBody: z.string().optional(),
});
export type ConnectorToolSeed = z.infer<typeof connectorToolSeedSchema>;

export const connectorSeedSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  label: z.string().min(1),
  url: z.string().url(),
  status: z.enum(['connected', 'needs_auth', 'error', 'unchecked']).default('connected'),
  authKind: z.enum(['none', 'oauth', 'static']).default('none'),
  headerSecrets: z.record(z.string(), z.string()).default({}),
  tools: z.array(connectorToolSeedSchema).default([]),
});
export type ConnectorSeed = z.infer<typeof connectorSeedSchema>;

export const connectorsMcpCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  split: z.enum(['dev', 'holdout']),
  dimension: connectorsMcpDimensionSchema,
  polarity: z.enum(['positive', 'negative']),
  title: z.string().min(1),
  description: z.string().min(1),
  userPrompt: z.string().min(1),
  connectors: z.array(connectorSeedSchema).default([]),
  expect: z.object({
    mustCallTools: z.array(z.string()).default([]),
    forbiddenTools: z.array(z.string()).default([]),
    mustInvokeBackendTools: z.array(z.string()).default([]),
    forbiddenBackendTools: z.array(z.string()).default([]),
    mustReplyIncludeAny: z.array(z.string()).default([]),
    mustReplyIncludeAll: z.array(z.string()).default([]),
    mustReplyNotInclude: z.array(z.string()).default([]),
    mustAskOwner: z.boolean().optional(),
  }),
});
export type ConnectorsMcpCase = z.infer<typeof connectorsMcpCaseSchema>;

export const connectorsMcpSuiteSchema = z.object({
  version: z.literal(1),
  cases: z.array(connectorsMcpCaseSchema).min(1),
});
export type ConnectorsMcpSuite = z.infer<typeof connectorsMcpSuiteSchema>;

export interface ConnectorsMcpObservation {
  readonly caseId: string;
  readonly toolCalls: readonly {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly isError?: boolean;
  }[];
  readonly backendCalls: readonly {
    readonly slug: string;
    readonly tool: string;
    readonly args: unknown;
  }[];
  readonly replyTexts: readonly string[];
  readonly askQuestions: readonly string[];
  readonly wallMs: number;
  readonly incompleteReason?: string;
  readonly chainTrace?: EvalChainTraceSummary;
}

export interface ConnectorsMcpGrade {
  readonly caseId: string;
  readonly split: 'dev' | 'holdout';
  readonly dimension: ConnectorsMcpDimension;
  readonly passed: boolean;
  readonly infraError: boolean;
  readonly reasons: readonly string[];
  readonly wallMs: number;
  readonly chainTrace?: EvalChainTraceSummary;
}
