import { appendQuery, type CairnApiOpDef, defaultClientMessageId, enc } from './types.js';

export const TODO_AND_PROJECT_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'chief.btw',
    domain: 'chief',
    action: 'btw',
    method: 'POST',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/btw',
    summary: 'Ask a non-mutating side question (/btw) on a coordinator thread.',
    params: {
      teamId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID (defaults to instance team)',
      },
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
      question: {
        in: 'body',
        type: 'string',
        required: true,
        description: 'Side question text',
      },
      model: {
        in: 'body',
        type: 'string',
        description: 'Optional model override',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/btw`,
    buildBody: (input) => ({
      question: String(input.question ?? ''),
      ...(typeof input.model === 'string' && input.model.length > 0 ? { model: input.model } : {}),
    }),
  },
  {
    id: 'todos.btw',
    domain: 'todos',
    action: 'btw',
    method: 'POST',
    routeTemplate: '/api/todos/:id/btw',
    summary: 'Ask a non-mutating side question (/btw) on a task.',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
      question: {
        in: 'body',
        type: 'string',
        required: true,
        description: 'Side question text',
      },
      model: {
        in: 'body',
        type: 'string',
        description: 'Optional model override',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/btw`,
    buildBody: (input) => ({
      question: String(input.question ?? ''),
      ...(typeof input.model === 'string' && input.model.length > 0 ? { model: input.model } : {}),
    }),
  },
  {
    id: 'oar.btw',
    domain: 'oar',
    action: 'btw',
    method: 'POST',
    routeTemplate: '/api/oar/sessions/:id/btw',
    summary: 'Ask a non-mutating side question (/btw) on an OAR session.',
    params: {
      sessionId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'OAR session ID',
      },
      question: {
        in: 'body',
        type: 'string',
        required: true,
        description: 'Side question text',
      },
      model: {
        in: 'body',
        type: 'string',
        description: 'Optional model override',
      },
    },
    buildPath: (input) => `/api/oar/sessions/${enc(input.sessionId, 'sessionId')}/btw`,
    buildBody: (input) => ({
      question: String(input.question ?? ''),
      ...(typeof input.model === 'string' && input.model.length > 0 ? { model: input.model } : {}),
    }),
  },
  {
    id: 'todos.recap',
    domain: 'todos',
    action: 'recap',
    method: 'GET',
    routeTemplate: '/api/todos/:id/recap',
    summary: 'Fetch the concise status recap for a task thread.',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/recap`,
  },
  {
    id: 'todos.ls',
    domain: 'todos',
    action: 'ls',
    method: 'GET',
    routeTemplate: '/api/todos',
    summary: 'List tasks (todos).',
    params: {
      archived: {
        in: 'query',
        type: 'boolean',
        cliFlag: 'archived',
        description: 'Include archived tasks',
      },
      section: {
        in: 'query',
        type: 'string',
        description: 'Optional section filter',
      },
    },
    buildPath: (input) =>
      appendQuery('/api/todos', [
        ['archived', input.archived === true ? 1 : undefined],
        ['section', typeof input.section === 'string' ? input.section : undefined],
      ]),
  },
  {
    id: 'todos.get',
    domain: 'todos',
    action: 'get',
    method: 'GET',
    routeTemplate: '/api/todos/:id',
    summary: 'Fetch a single task (todo) by ID.',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}`,
  },
  {
    id: 'todos.create',
    domain: 'todos',
    action: 'create',
    method: 'POST',
    routeTemplate: '/api/projects/:id/todos',
    summary: 'Create a new task inside a project.',
    params: {
      projectId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'project',
        description: 'Project ID',
      },
      title: { in: 'body', type: 'string', required: true, description: 'Task title' },
      spec: { in: 'body', type: 'string', description: 'Task prompt/spec' },
      body: { in: 'body', type: 'json', description: 'Full create-task JSON payload override' },
    },
    buildPath: (input) => `/api/projects/${enc(input.projectId, 'projectId')}/todos`,
    buildBody: (input) =>
      input.body && typeof input.body === 'object'
        ? input.body
        : {
            title: input.title,
            ...(input.spec !== undefined ? { spec: input.spec } : {}),
          },
  },
  {
    id: 'todos.send',
    domain: 'todos',
    action: 'send',
    method: 'POST',
    routeTemplate: '/api/todos/:id/messages',
    summary: 'Send a follow-up message to a task thread.',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
      content: { in: 'body', type: 'string', required: true, description: 'Message text' },
      clientMessageId: {
        in: 'body',
        type: 'string',
        cliFlag: 'client-message-id',
        description: 'Optional idempotency key',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/messages`,
    buildBody: (input, ctx) => ({
      content: String(input.content ?? ''),
      clientMessageId:
        typeof input.clientMessageId === 'string' && input.clientMessageId.length > 0
          ? input.clientMessageId
          : (ctx?.newClientMessageId?.() ?? defaultClientMessageId()),
    }),
  },
  {
    id: 'todos.patch',
    domain: 'todos',
    action: 'patch',
    method: 'PATCH',
    routeTemplate: '/api/todos/:id',
    summary: 'Update fields on a task (todo).',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
      title: { in: 'body', type: 'string', description: 'Updated task title' },
      body: { in: 'body', type: 'json', description: 'Patch JSON body override' },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}`,
    buildBody: (input) =>
      input.body && typeof input.body === 'object' ? input.body : { title: input.title },
  },
  {
    id: 'todos.archive',
    domain: 'todos',
    action: 'archive',
    method: 'POST',
    routeTemplate: '/api/todos/:id/archive',
    summary: 'Archive a task (todo).',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/archive`,
    buildBody: () => ({}),
  },
  {
    id: 'todos.unarchive',
    domain: 'todos',
    action: 'unarchive',
    method: 'POST',
    routeTemplate: '/api/todos/:id/unarchive',
    summary: 'Unarchive a task (todo).',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/unarchive`,
    buildBody: () => ({}),
  },
  {
    id: 'todos.stop-and-done',
    domain: 'todos',
    action: 'stop-and-done',
    method: 'POST',
    routeTemplate: '/api/todos/:id/stop-and-done',
    summary: 'Stop a running task and mark it done.',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/stop-and-done`,
    buildBody: () => ({}),
  },
  {
    id: 'todos.delete',
    domain: 'todos',
    action: 'delete',
    method: 'DELETE',
    routeTemplate: '/api/todos/:id',
    summary: 'Delete a task (todo).',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}`,
  },
  {
    id: 'todos.orchestrate',
    domain: 'todos',
    action: 'orchestrate',
    method: 'POST',
    routeTemplate: '/api/todos/:id/orchestrate',
    summary: 'Trigger or retry orchestration for a task (todo).',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/orchestrate`,
  },
  {
    id: 'todos.design',
    domain: 'todos',
    action: 'design',
    method: 'GET',
    routeTemplate: '/api/todos/:id/design',
    summary: 'Fetch design pages attached to a task (todo).',
    params: {
      todoId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Task (todo) ID',
      },
    },
    buildPath: (input) => `/api/todos/${enc(input.todoId, 'todoId')}/design`,
  },
  {
    id: 'projects.ls',
    domain: 'projects',
    action: 'ls',
    method: 'GET',
    routeTemplate: '/api/projects',
    summary: 'List projects on the instance.',
    params: {
      includeArchived: {
        in: 'query',
        type: 'boolean',
        cliFlag: 'include-archived',
        description: 'Include archived projects',
      },
    },
    buildPath: (input) =>
      appendQuery('/api/projects', [
        ['includeArchived', input.includeArchived === true ? 1 : undefined],
      ]),
  },
  {
    id: 'projects.create',
    domain: 'projects',
    action: 'create',
    method: 'POST',
    routeTemplate: '/api/projects',
    summary: 'Create a project on the instance.',
    params: {
      body: { in: 'body', type: 'json', required: true, description: 'Project payload JSON' },
    },
    buildPath: () => '/api/projects',
    buildBody: (input) => input.body,
  },
];
