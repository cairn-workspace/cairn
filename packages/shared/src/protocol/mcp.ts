export const MCP_TOOLS_READ = [
  'Todos',
  'Projects',
  'Conversation',
  'Schedules',
  'Attachment',
  'Skills',
  'Machines',
  'Issues',
  'Pull Requests',
  'Workflow Runs',
  'Threads Waiting on Me',
  'Read Thread',
  'Thread Pull Requests',
  'Wait Thread',
  'Search Threads',
] as const;

export const MCP_TOOLS_WRITE = [
  'Create Todo',
  'Update Todo',
  'Message Todo',
  'Confirm Builds',
  'Merge Builds',
  'Cancel Builds',
  'Complete Todos',
  'Close Todos',
  'Reopen Todos',
  'Schedule Todo',
  'Unschedule Todo',
  'Start Thread',
  'Reply Thread',
  'Interrupt Thread',
] as const;

export const MCP_CAPABILITY_GROUPS = [
  'Read the workspace',
  'Read the repo',
  'Read progress',
  'Organize work',
  'Run work',
  'Manage lifecycle',
] as const;

export const MCP_CONNECT_FAILED_CANON = 'connect failed — its tools are unavailable this turn';

export const MCP_NOT_IN_CONFIG_CANON = 'not in local config — its tools are unavailable this turn';

export const MCP_MIN_CLI_VERSION_GATE_OBSERVED = '0.1.45';

export const MCP_MIN_CLI_VERSION = '0.2.0';

export const MCP_TOOL_REGISTRY = [
  { grant: 'Todos', name: 'todos', kind: 'read' },
  { grant: 'Projects', name: 'projects', kind: 'read' },
  { grant: 'Conversation', name: 'conversation', kind: 'read' },
  { grant: 'Schedules', name: 'schedules', kind: 'read' },
  { grant: 'Attachment', name: 'read_attachment', kind: 'read' },
  { grant: 'Skills', name: 'skills', kind: 'read' },
  { grant: 'Machines', name: 'machines', kind: 'read' },
  { grant: 'Issues', name: 'issues', kind: 'read' },
  { grant: 'Pull Requests', name: 'pull_requests', kind: 'read' },
  { grant: 'Workflow Runs', name: 'workflow_runs', kind: 'read' },
  { grant: 'Threads Waiting on Me', name: 'threads_waiting_on_me', kind: 'read' },
  { grant: 'Read Thread', name: 'read_thread', kind: 'read' },
  { grant: 'Thread Pull Requests', name: 'thread_pull_requests', kind: 'read' },
  { grant: 'Wait Thread', name: 'wait_thread', kind: 'read' },
  { grant: 'Search Threads', name: 'search_threads', kind: 'read' },
  { grant: 'Create Todo', name: 'create_todo', kind: 'write' },
  { grant: 'Update Todo', name: 'update_todo', kind: 'write' },
  { grant: 'Message Todo', name: 'message_todo', kind: 'write' },
  { grant: 'Confirm Builds', name: 'confirm_builds', kind: 'write' },
  { grant: 'Merge Builds', name: 'merge_builds', kind: 'write' },
  { grant: 'Cancel Builds', name: 'cancel_builds', kind: 'write' },
  { grant: 'Complete Todos', name: 'complete_todos', kind: 'write' },
  { grant: 'Close Todos', name: 'close_todos', kind: 'write' },
  { grant: 'Reopen Todos', name: 'reopen_todos', kind: 'write' },
  { grant: 'Schedule Todo', name: 'schedule_todo', kind: 'write' },
  { grant: 'Unschedule Todo', name: 'unschedule_todo', kind: 'write' },
  { grant: 'Start Thread', name: 'start_thread', kind: 'write' },
  { grant: 'Reply Thread', name: 'reply_thread', kind: 'write' },
  { grant: 'Interrupt Thread', name: 'interrupt_thread', kind: 'write' },
] as const satisfies readonly { grant: string; name: string; kind: 'read' | 'write' }[];

export type McpToolKind = (typeof MCP_TOOL_REGISTRY)[number]['kind'];

export const MCP_REGISTRY_BY_NAME: ReadonlyMap<string, (typeof MCP_TOOL_REGISTRY)[number]> =
  new Map(MCP_TOOL_REGISTRY.map((t) => [t.name, t]));
