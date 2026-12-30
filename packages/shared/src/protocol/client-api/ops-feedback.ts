import { type CairnApiOpDef, enc } from './types.js';

export const FEEDBACK_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'feedback.submit',
    domain: 'feedback',
    action: 'submit',
    method: 'POST',
    routeTemplate: '/api/feedback',
    summary: 'Submit a sanitized bug report to the local durable outbox (idempotent by reportId).',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: {
      message: {
        in: 'body',
        type: 'string',
        required: true,
        cliFlag: 'message',
        description: 'Bug description (1-4000 characters)',
      },
      route: {
        in: 'body',
        type: 'string',
        cliFlag: 'route',
        description: 'App route or screen where the issue happened',
      },
      errorSummary: {
        in: 'body',
        type: 'string',
        cliFlag: 'error-summary',
        description: 'Short error summary used to group matching reports',
      },
      includeLogs: {
        in: 'body',
        type: 'boolean',
        cliFlag: 'include-logs',
        description: 'Include sanitized local log tails (default true; pass false to omit)',
      },
      reportId: {
        in: 'body',
        type: 'string',
        cliFlag: 'report-id',
        description: 'Stable idempotency ID (reuse for retries of the same report)',
      },
      clientContext: {
        in: 'body',
        type: 'json',
        description: 'Originating desktop client platform, arch, appVersion, osVersion and channel',
      },
      clientLogs: {
        in: 'body',
        type: 'string',
        description: 'Originating client pre-sanitized technical log tail (max 16000 chars)',
      },
      attachments: {
        in: 'body',
        type: 'json',
        description: 'Optional sanitized attachment metadata (max 5 files)',
      },
    },
    buildPath: () => '/api/feedback',
    buildBody: (input) => ({
      message: input.message,
      ...(typeof input.route === 'string' ? { route: input.route } : {}),
      ...(typeof input.errorSummary === 'string' ? { errorSummary: input.errorSummary } : {}),
      ...(typeof input.includeLogs === 'boolean' ? { includeLogs: input.includeLogs } : {}),
      ...(typeof input.reportId === 'string' ? { reportId: input.reportId } : {}),
      ...(input.clientContext !== undefined ? { clientContext: input.clientContext } : {}),
      ...(typeof input.clientLogs === 'string' ? { clientLogs: input.clientLogs } : {}),
      ...(Array.isArray(input.attachments) ? { attachments: input.attachments } : {}),
    }),
  },
  {
    id: 'feedback.status',
    domain: 'feedback',
    action: 'status',
    method: 'GET',
    routeTemplate: '/api/feedback/:reportId',
    summary: 'Check the delivery status and GitHub issue URL of a feedback report.',
    agentPolicy: { group: 'read-settings', risk: 'low', readOnly: true },
    params: {
      reportId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Report ID returned by feedback submit',
      },
    },
    buildPath: (input) => `/api/feedback/${enc(input.reportId, 'reportId')}`,
  },
];
