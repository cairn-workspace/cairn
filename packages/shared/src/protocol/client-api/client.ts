import type {
  FeedbackAttachment,
  FeedbackClientContext,
  FeedbackLogsResponse,
  FeedbackStatusResponse,
  FeedbackSubmitResponse,
} from '../../tools/remote-access.js';
import { CAIRN_API_OP_BY_ID, invokeCairnApiOp } from './registry.js';
import type {
  CairnApiTransport,
  CairnOpInput,
  CairnRequestContext,
  OutgoingMessageInput,
} from './types.js';

function requireOp(id: string) {
  const op = CAIRN_API_OP_BY_ID.get(id);
  if (!op) throw new Error(`Unknown Cairn API operation: ${id}`);
  return op;
}

export function createCairnApiClient(transport: CairnApiTransport, ctx?: CairnRequestContext) {
  const call = <T = unknown>(id: string, input: CairnOpInput = {}): Promise<T> =>
    invokeCairnApiOp<T>(transport, requireOp(id), input, ctx);

  return {
    bootstrap: {
      get: <T = unknown>(opts?: { teamId?: string; mode?: 'full' | 'skeleton' }) =>
        call<T>('bootstrap.get', opts ?? {}),
    },
    instance: {
      get: <T = unknown>() => call<T>('instance.get'),
    },
    conversations: {
      messages: <T = unknown>(conversationId: string, limit = 40) =>
        call<T>('conversations.messages', { conversationId, limit }),
      send: <T = unknown>(conversationId: string, message: OutgoingMessageInput) =>
        call<T>('conversations.send', { conversationId, ...message }),
    },
    chief: {
      threads: <T = unknown>(teamId: string) => call<T>('chief.threads', { teamId }),
      thread: <T = unknown>(teamId: string, threadId: string) =>
        call<T>('chief.thread', { teamId, threadId }),
      start: <T = unknown>(teamId: string, message: OutgoingMessageInput) =>
        call<T>('chief.start', { teamId, ...message }),
      stop: <T = unknown>(teamId: string, threadId: string) =>
        call<T>('chief.stop', { teamId, threadId }),
      retry: <T = unknown>(teamId: string, threadId: string) =>
        call<T>('chief.retry', { teamId, threadId }),
      steer: <T = unknown>(teamId: string, threadId: string, messageId: string) =>
        call<T>('chief.steer', { teamId, threadId, messageId }),
      withdraw: <T = unknown>(teamId: string, threadId: string, messageId: string) =>
        call<T>('chief.withdraw', { teamId, threadId, messageId }),
      channel: <T = unknown>(teamId: string, projectId: string) =>
        call<T>('chief.channel', { teamId, projectId }),
      flushHolding: <T = unknown>(teamId: string, threadId: string) =>
        call<T>('chief.flush-holding', { teamId, threadId }),
      answer: <T = unknown>(
        teamId: string,
        threadId: string,
        requestId: string,
        answers: unknown,
      ) => call<T>('chief.answer', { teamId, threadId, requestId, answers }),
      cancel: <T = unknown>(teamId: string, threadId: string, requestId: string) =>
        call<T>('chief.cancel', { teamId, threadId, requestId }),
      presence: <T = unknown>(teamId: string, body: unknown) =>
        call<T>('chief.presence', { teamId, body }),
      notificationDeliveryFailed: <T = unknown>(
        teamId: string,
        entityId: string,
        deliveryId: string,
      ) => call<T>('chief.notification-delivery-failed', { teamId, entityId, deliveryId }),
      answerSecret: <T = unknown>(teamId: string, answer: unknown) =>
        call<T>('chief.answer-secret', { teamId, answer }),
      answerCode: <T = unknown>(teamId: string, answer: unknown) =>
        call<T>('chief.answer-code', { teamId, answer }),
      answerConnector: <T = unknown>(teamId: string, answer: unknown) =>
        call<T>('chief.answer-connector', { teamId, answer }),
      answerProjectCreate: <T = unknown>(teamId: string, answer: unknown) =>
        call<T>('chief.answer-project-create', { teamId, answer }),
      design: <T = unknown>(threadId: string) => call<T>('chief.design', { threadId }),
      btw: <T = unknown>(teamId: string, threadId: string, question: string, model?: string) =>
        call<T>('chief.btw', { teamId, threadId, question, ...(model ? { model } : {}) }),
      compaction: <T = unknown>(teamId: string, threadId: string, compactionId: string) =>
        call<T>('chief.compaction', { teamId, threadId, compactionId }),
    },
    todos: {
      ls: <T = unknown>(opts?: { archived?: boolean; section?: string }) =>
        call<T>('todos.ls', { ...opts }),
      get: <T = unknown>(todoId: string) => call<T>('todos.get', { todoId }),
      create: <T = unknown>(projectId: string, body: unknown) =>
        call<T>('todos.create', { projectId, body }),
      send: <T = unknown>(todoId: string, content: string, clientMessageId?: string) =>
        call<T>('todos.send', {
          todoId,
          content,
          ...(clientMessageId ? { clientMessageId } : {}),
        }),
      patch: <T = unknown>(todoId: string, body: unknown) =>
        call<T>('todos.patch', { todoId, body }),
      archive: <T = unknown>(todoId: string) => call<T>('todos.archive', { todoId }),
      unarchive: <T = unknown>(todoId: string) => call<T>('todos.unarchive', { todoId }),
      resume: <T = { userResumeAt: number | null }>(todoId: string, resume: boolean) =>
        call<T>('todos.resume', { todoId, resume }),
      app: <T = unknown>(todoId: string, act: string) => call<T>('todos.app', { todoId, act }),
      appOutput: <T = unknown>(todoId: string) => call<T>('todos.app-output', { todoId }),
      stopAndDone: <T = unknown>(todoId: string) => call<T>('todos.stop-and-done', { todoId }),
      delete: <T = unknown>(todoId: string) => call<T>('todos.delete', { todoId }),
      orchestrate: <T = unknown>(todoId: string) => call<T>('todos.orchestrate', { todoId }),
      design: <T = unknown>(todoId: string) => call<T>('todos.design', { todoId }),
      btw: <T = unknown>(todoId: string, question: string, model?: string) =>
        call<T>('todos.btw', { todoId, question, ...(model ? { model } : {}) }),
      recap: <T = unknown>(todoId: string) => call<T>('todos.recap', { todoId }),
    },
    feedback: {
      submit: (input: {
        message: string;
        route?: string;
        errorSummary?: string;
        includeLogs?: boolean;
        reportId?: string;
        clientContext?: FeedbackClientContext;
        clientLogs?: string;
        attachments?: readonly FeedbackAttachment[];
      }) => call<FeedbackSubmitResponse>('feedback.submit', { ...input }),
      logs: () => call<FeedbackLogsResponse>('feedback.logs', {}),
      status: (reportId: string) => call<FeedbackStatusResponse>('feedback.status', { reportId }),
    },
    projects: {
      ls: <T = unknown>(opts?: { includeArchived?: boolean }) =>
        call<T>('projects.ls', { ...opts }),
      create: <T = unknown>(body: unknown) => call<T>('projects.create', { body }),
      teamLs: <T = unknown>(teamId: string, opts?: { includeArchived?: boolean }) =>
        call<T>('projects.team-ls', { teamId, ...opts }),
      teamCreate: <T = unknown>(teamId: string, body: unknown) =>
        call<T>('projects.team-create', { teamId, body }),
      patch: <T = unknown>(projectId: string, body: unknown) =>
        call<T>('projects.patch', { projectId, body }),
      archive: <T = unknown>(projectId: string) => call<T>('projects.archive', { projectId }),
      unarchive: <T = unknown>(projectId: string) => call<T>('projects.unarchive', { projectId }),
      delete: <T = unknown>(projectId: string) => call<T>('projects.delete', { projectId }),
      branches: <T = unknown>(projectId: string) => call<T>('projects.branches', { projectId }),
    },
    oar: {
      sessions: <T = unknown>(opts?: { kind?: string; limit?: number }) =>
        call<T>('oar.sessions', { ...opts }),
      session: <T = unknown>(sessionId: string) => call<T>('oar.session', { sessionId }),
      stop: <T = unknown>(sessionId: string) => call<T>('oar.stop', { sessionId }),
      btw: <T = unknown>(sessionId: string, question: string, model?: string) =>
        call<T>('oar.btw', { sessionId, question, ...(model ? { model } : {}) }),
    },
    memories: {
      ls: <T = unknown>(teamId: string) => call<T>('memories.ls', { teamId }),
      patch: <T = unknown>(
        teamId: string,
        memoryId: string,
        body: { title?: string; content: string },
      ) => call<T>('memories.patch', { teamId, memoryId, ...body }),
      delete: <T = unknown>(teamId: string, memoryId: string) =>
        call<T>('memories.delete', { teamId, memoryId }),
    },
    skills: {
      ls: <T = unknown>(teamId?: string) => call<T>('skills.ls', { teamId }),
      get: <T = unknown>(teamId: string, skillId: string) =>
        call<T>('skills.get', { teamId, skillId }),
      file: <T = unknown>(teamId: string, skillId: string, fileName?: string) =>
        call<T>('skills.file', { teamId, skillId, ...(fileName ? { fileName } : {}) }),
      create: <T = unknown>(body: unknown, teamId?: string) =>
        call<T>('skills.create', { teamId, body }),
      update: <T = unknown>(teamId: string, skillId: string, body: unknown) =>
        call<T>('skills.update', { teamId, skillId, body }),
      delete: <T = unknown>(teamId: string, skillId: string) =>
        call<T>('skills.delete', { teamId, skillId }),
      lock: <T = unknown>(teamId: string, skillId: string, locked: boolean) =>
        call<T>('skills.lock', { teamId, skillId, locked }),
      archived: <T = unknown>(teamId: string) => call<T>('skills.archived', { teamId }),
      restore: <T = unknown>(teamId: string, skillId: string) =>
        call<T>('skills.restore', { teamId, skillId }),
      versions: <T = unknown>(teamId: string, skillId: string) =>
        call<T>('skills.versions', { teamId, skillId }),
      rollback: <T = unknown>(teamId: string, skillId: string, versionId?: string) =>
        call<T>('skills.rollback', { teamId, skillId, ...(versionId ? { versionId } : {}) }),
    },
    drafts: {
      get: <T = unknown>(teamId: string, scope: string) => call<T>('drafts.get', { teamId, scope }),
      save: <T = unknown>(teamId: string, scope: string, content: string) =>
        call<T>('drafts.save', { teamId, scope, content }),
    },
    usage: {
      daily: <T = unknown>(teamId: string, days = 371, tz?: string) =>
        call<T>('usage.daily', { teamId, days, ...(tz ? { tz } : {}) }),
      conversations: <T = unknown>(teamId: string) => call<T>('usage.conversations', { teamId }),
    },
    artifacts: {
      ls: <T = unknown>() => call<T>('artifacts.ls'),
      of: <T = unknown>(attachmentId: string) => call<T>('artifacts.of', { attachmentId }),
      notes: <T = unknown>(teamId: string) => call<T>('artifacts.notes', { teamId }),
      addNote: <T = unknown>(teamId: string, body: unknown) =>
        call<T>('artifacts.addNote', { teamId, body }),
      editNote: <T = unknown>(teamId: string, noteId: string, body: unknown) =>
        call<T>('artifacts.editNote', { teamId, noteId, body }),
      removeNote: <T = unknown>(teamId: string, noteId: string) =>
        call<T>('artifacts.removeNote', { teamId, noteId }),
      todoVersions: <T = unknown>(todoId: string, fileName: string) =>
        call<T>('artifacts.todoVersions', { todoId, fileName }),
      threadVersions: <T = unknown>(threadId: string, fileName: string) =>
        call<T>('artifacts.threadVersions', { threadId, fileName }),
      restoreTodoVersion: <T = unknown>(
        todoId: string,
        fileName: string,
        restoredFromVersionId: string,
      ) => call<T>('artifacts.restoreTodoVersion', { todoId, fileName, restoredFromVersionId }),
      restoreThreadVersion: <T = unknown>(
        threadId: string,
        fileName: string,
        restoredFromVersionId: string,
      ) => call<T>('artifacts.restoreThreadVersion', { threadId, fileName, restoredFromVersionId }),
    },
    uploads: {
      grant: <T = unknown>(body: unknown) => call<T>('uploads.grant', { body }),
    },
    fs: {
      pick: <T = unknown>() => call<T>('fs.pick'),
    },
    settings: {
      agentToolsGet: <T = unknown>(teamId: string) =>
        call<T>('settings.agent-tools-get', { teamId }),
      agentToolsUpdate: <T = unknown>(teamId: string, groups: Partial<Record<string, boolean>>) =>
        call<T>('settings.agent-tools-update', { teamId, groups }),
      agentSnapshot: <T = unknown>(teamId: string) =>
        call<T>('settings.agent-snapshot', { teamId }),
    },
    voice: {
      status: <T = unknown>(teamId: string) => call<T>('voice.status', { teamId }),
    },
    github: {
      repos: <T = unknown>(opts?: { teamId?: string; q?: string }) =>
        call<T>('github.repos', opts ?? {}),
    },
    user: {
      patchMe: <T = unknown>(body: { locale?: 'zh' | 'en' | null }) =>
        call<T>('user.patch-me', { body }),
    },
    search: {
      query: <T = unknown>(q: string) => call<T>('search.query', { q }),
    },
  };
}

export type CairnApiClient = ReturnType<typeof createCairnApiClient>;
