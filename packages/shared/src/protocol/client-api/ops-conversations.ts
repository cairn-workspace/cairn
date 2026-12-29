import {
  appendQuery,
  buildOutgoingMessageBody,
  type CairnApiOpDef,
  enc,
  TEAM_ID_PARAM,
} from './types.js';

export const CONVERSATION_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'conversations.messages',
    domain: 'conversations',
    action: 'messages',
    method: 'GET',
    routeTemplate: '/api/conversations/:id/messages',
    summary: 'List messages in a conversation or coordinator thread.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: {
      conversationId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Conversation or thread ID',
      },
      limit: {
        in: 'query',
        type: 'number',
        description: 'Maximum number of messages to return',
      },
    },
    buildPath: (input) =>
      appendQuery(`/api/conversations/${enc(input.conversationId, 'conversationId')}/messages`, [
        ['limit', typeof input.limit === 'number' ? input.limit : undefined],
      ]),
  },
  {
    id: 'conversations.send',
    domain: 'conversations',
    action: 'send',
    method: 'POST',
    routeTemplate: '/api/conversations/:id/messages',
    summary: 'Send a message into an existing conversation or coordinator thread.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      conversationId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Conversation or thread ID',
      },
      content: {
        in: 'body',
        type: 'string',
        required: true,
        description: 'Message text',
      },
      clientMessageId: {
        in: 'body',
        type: 'string',
        cliFlag: 'client-message-id',
        description: 'Idempotency key for this message',
      },
      projectId: {
        in: 'body',
        type: 'string',
        cliFlag: 'project',
        description: 'Optional project context ID',
      },
      arrival: {
        in: 'body',
        type: 'json',
        description: 'Optional arrival metadata JSON',
      },
      tz: {
        in: 'body',
        type: 'string',
        description: 'Optional IANA timezone override',
      },
      replyUiContext: {
        in: 'body',
        type: 'string',
        description:
          'Optional single-turn ReplyUi dirty state context injected into the Coordinator prompt only.',
      },
      deferQuestions: {
        in: 'body',
        type: 'boolean',
        description:
          'When true, keep pending Coordinator questions parked instead of answering or closing them with this message.',
      },
    },
    buildPath: (input) =>
      `/api/conversations/${enc(input.conversationId, 'conversationId')}/messages`,
    buildBody: (input, ctx) =>
      buildOutgoingMessageBody(
        {
          content: String(input.content ?? ''),
          ...(typeof input.clientMessageId === 'string'
            ? { clientMessageId: input.clientMessageId }
            : {}),
          ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}),
          ...(input.arrival !== undefined ? { arrival: input.arrival } : {}),
          ...(typeof input.tz === 'string' ? { tz: input.tz } : {}),
          ...(typeof input.replyUiContext === 'string'
            ? { replyUiContext: input.replyUiContext }
            : {}),
          ...(input.deferQuestions === true ? { deferQuestions: true } : {}),
        },
        ctx,
      ),
  },
  {
    id: 'chief.threads',
    domain: 'chief',
    action: 'threads',
    method: 'GET',
    routeTemplate: '/api/teams/:id/chief/threads',
    summary: 'List coordinator threads for a team.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: {
      teamId: TEAM_ID_PARAM,
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads`,
  },
  {
    id: 'chief.thread',
    domain: 'chief',
    action: 'thread',
    method: 'GET',
    routeTemplate: '/api/teams/:id/chief/threads/:tid',
    summary: 'Fetch details and active run status for a coordinator thread.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}`,
  },
  {
    id: 'chief.start',
    domain: 'chief',
    action: 'start',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads',
    summary: 'Start a new coordinator thread with an initial message.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: TEAM_ID_PARAM,
      content: {
        in: 'body',
        type: 'string',
        required: true,
        description: 'Initial message text',
      },
      clientMessageId: {
        in: 'body',
        type: 'string',
        cliFlag: 'client-message-id',
        description: 'Idempotency key for this message',
      },
      projectId: {
        in: 'body',
        type: 'string',
        cliFlag: 'project',
        description: 'Optional project context ID',
      },
      arrival: {
        in: 'body',
        type: 'json',
        description: 'Optional arrival metadata JSON',
      },
      tz: {
        in: 'body',
        type: 'string',
        description: 'Optional IANA timezone override',
      },
      replyUiContext: {
        in: 'body',
        type: 'string',
        description:
          'Optional single-turn ReplyUi dirty state context injected into the Coordinator prompt only.',
      },
      deferQuestions: {
        in: 'body',
        type: 'boolean',
        description:
          'When true, keep pending Coordinator questions parked instead of answering or closing them with this message.',
      },
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads`,
    buildBody: (input, ctx) =>
      buildOutgoingMessageBody(
        {
          content: String(input.content ?? ''),
          ...(typeof input.clientMessageId === 'string'
            ? { clientMessageId: input.clientMessageId }
            : {}),
          ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}),
          ...(input.arrival !== undefined ? { arrival: input.arrival } : {}),
          ...(typeof input.tz === 'string' ? { tz: input.tz } : {}),
          ...(typeof input.replyUiContext === 'string'
            ? { replyUiContext: input.replyUiContext }
            : {}),
          ...(input.deferQuestions === true ? { deferQuestions: true } : {}),
        },
        ctx,
      ),
  },
  {
    id: 'chief.stop',
    domain: 'chief',
    action: 'stop',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/stop',
    summary: 'Stop the active run on a coordinator thread.',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/stop`,
    buildBody: () => ({}),
  },
  {
    id: 'chief.retry',
    domain: 'chief',
    action: 'retry',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/retry',
    summary: 'Retry failed turns on a coordinator thread.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/retry`,
    buildBody: () => undefined,
  },
  {
    id: 'chief.steer',
    domain: 'chief',
    action: 'steer',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/messages/:mid/steer',
    summary: 'Promote a queued user message to steer the running coordinator turn.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
      messageId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'message',
        description: 'Queued message ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/messages/${enc(input.messageId, 'messageId')}/steer`,
    buildBody: () => ({}),
  },
  {
    id: 'chief.withdraw',
    domain: 'chief',
    action: 'withdraw',
    method: 'DELETE',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/messages/:mid',
    summary: 'Withdraw a queued message from a coordinator thread.',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
      messageId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'message',
        description: 'Message ID to withdraw',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/messages/${enc(input.messageId, 'messageId')}`,
  },
  {
    id: 'chief.channel',
    domain: 'chief',
    action: 'channel',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/channels/:projectId',
    summary: 'Ensure and return the coordinator channel thread for a project.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: TEAM_ID_PARAM,
      projectId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'project',
        description: 'Project ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/channels/${enc(input.projectId, 'projectId')}`,
    buildBody: () => ({}),
  },
  {
    id: 'chief.flush-holding',
    domain: 'chief',
    action: 'flush-holding',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads/:threadId/holding-updates/flush',
    summary: 'Flush held worker updates into a coordinator thread.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/holding-updates/flush`,
    buildBody: () => ({}),
  },
  {
    id: 'chief.answer',
    domain: 'chief',
    action: 'answer',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/questions/:requestId/answer',
    summary: 'Answer a pending coordinator question or approval card.',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
      requestId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'request',
        description: 'Question request ID',
      },
      answers: {
        in: 'body',
        type: 'json',
        required: true,
        description: 'JSON array of answers',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/questions/${enc(input.requestId, 'requestId')}/answer`,
    buildBody: (input) => ({ answers: input.answers }),
  },
  {
    id: 'chief.cancel',
    domain: 'chief',
    action: 'cancel',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/questions/:requestId/cancel',
    summary: 'Cancel/dismiss a pending coordinator question card.',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: {
      teamId: TEAM_ID_PARAM,
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
      requestId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'request',
        description: 'Question request ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/questions/${enc(input.requestId, 'requestId')}/cancel`,
    buildBody: () => ({}),
  },
  {
    id: 'chief.presence',
    domain: 'chief',
    action: 'presence',
    method: 'POST',
    routeTemplate: '/api/teams/:id/presence',
    summary: 'Report desktop/web client focus and idle presence.',
    uiOnly: true,
    agentPolicy: { group: 'switch-runtime', risk: 'low' },
    params: {
      teamId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID',
      },
      body: {
        in: 'body',
        type: 'json',
        required: true,
        description: 'Presence payload',
      },
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/presence`,
    buildBody: (input) => input.body,
  },
  {
    id: 'chief.notification-delivery-failed',
    domain: 'chief',
    action: 'notification-delivery-failed',
    method: 'POST',
    routeTemplate: '/api/teams/:id/notifications/:entityId/delivery-failed',
    summary:
      'Report desktop notification delivery failure so the server can fall back to away push.',
    uiOnly: true,
    agentPolicy: { group: 'switch-runtime', risk: 'low' },
    params: {
      teamId: { in: 'path', type: 'string', required: true, description: 'Team ID' },
      entityId: {
        in: 'path',
        type: 'string',
        required: true,
        description: 'Notification entity ID',
      },
      deliveryId: {
        in: 'body',
        type: 'string',
        required: true,
        description: 'Delivery attempt ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/notifications/${enc(input.entityId, 'entityId')}/delivery-failed`,
    buildBody: (input) => ({ deliveryId: input.deliveryId }),
  },
  {
    id: 'chief.answer-secret',
    domain: 'chief',
    action: 'answer-secret',
    method: 'POST',
    routeTemplate: '/api/teams/:id/secret-requests',
    summary: 'Answer a pending secret request card.',
    uiOnly: true,
    agentPolicy: { group: 'confirm-actions', risk: 'forbid' },
    params: {
      teamId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID',
      },
      answer: {
        in: 'body',
        type: 'json',
        required: true,
        description: 'Secret request answer payload',
      },
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/secret-requests`,
    buildBody: (input) => input.answer,
  },
];
