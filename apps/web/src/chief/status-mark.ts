import type { ChiefContent, ChiefStreamItem } from '../fixtures/records.js';

export type StatusMarkId =
  | 'idle'
  | 'think'
  | 'write'
  | 'look'
  | 'run'
  | 'task'
  | 'ask'
  | 'error'
  | 'offline';

export interface StatusMarkView {
  id: StatusMarkId;
  label: string;
  announce: boolean;
}

export const STATUS_MARK_LABELS: Record<StatusMarkId, string> = {
  idle: '',
  think: '正在思考',
  write: '正在回复',
  look: '正在查看项目',
  run: '正在运行命令',
  task: '正在创建任务',
  ask: '等你确认',
  error: '出错了',
  offline: '等待执行机上线',
};

const OUTAGE_LABEL = '等待恢复';
const RESPONDING_KEY = '模型输出中…';
const QUOTA_WAIT_PREFIX = '等额度';
const QUEUED_PREFIX = '排队中';

const RUN_TOOL = /bash|shell|exec|command|terminal/i;
const TASK_TOOLS = new Set([
  'create_todo',
  'dispatch_task',
  'open_thread',
  'message_thread',
  'automations',
  'schedule_create',
]);
const TASK_TOOL = /dispatch|todowrite|create_task|^task$/i;
const LOOK_TOOLS = new Set([
  'projects',
  'todos',
  'threads',
  'models',
  'machines',
  'skills',
  'docs',
  'issues',
  'pull_requests',
  'workflow_runs',
  'conversation',
  'memories',
  'needs_you',
  'usage',
  'get_schedule',
  'wakes',
  'browser_snapshot',
  'desktop_snapshot',
]);
const LOOK_TOOL = /read|grep|glob|search|list|fetch|view/i;

export function toolMarkState(tool: string): StatusMarkId {
  if (RUN_TOOL.test(tool)) return 'run';
  if (TASK_TOOLS.has(tool) || TASK_TOOL.test(tool)) return 'task';
  if (LOOK_TOOLS.has(tool) || LOOK_TOOL.test(tool)) return 'look';
  return 'think';
}

type LastTurn = 'reply' | 'error' | 'stopped' | null;

function lastTurnOf(stream: readonly ChiefStreamItem[]): LastTurn {
  const last = stream.findLast(
    (item) =>
      item.kind === 'user' ||
      item.kind === 'robot' ||
      item.kind === 'error' ||
      item.kind === 'stopped',
  );
  if (last?.kind === 'robot') return 'reply';
  if (last?.kind === 'error') return 'error';
  if (last?.kind === 'stopped') return 'stopped';
  return null;
}

export interface StatusMarkInput {
  chief: Pick<ChiefContent, 'running' | 'runningTool' | 'stream' | 'outage'>;
  questionPending: boolean;
}

function view(id: StatusMarkId, label = STATUS_MARK_LABELS[id], announce = true): StatusMarkView {
  return { id, label, announce };
}

export function statusMarkView({ chief, questionPending }: StatusMarkInput): StatusMarkView {
  if (questionPending) return view('ask');
  if (chief.outage != null) return view('offline', OUTAGE_LABEL, false);
  const stream = chief.stream ?? [];
  if (chief.running !== true) return view(lastTurnOf(stream) === 'error' ? 'error' : 'idle');
  const live = stream.findLast((item) => item.kind === 'streaming' || item.kind === 'robot');
  const liveTool =
    live?.kind === 'streaming' || live?.kind === 'robot'
      ? live.tools?.findLast((row) => row.running === true)?.label
      : undefined;
  const tool = chief.runningTool ?? liveTool;
  if (tool != null) return view(toolMarkState(tool));
  if (live?.kind === 'streaming' && live.queueWait?.kind === 'machine-offline')
    return view('offline');
  if (live?.kind === 'streaming' && live.label.startsWith(QUOTA_WAIT_PREFIX))
    return view('offline', QUOTA_WAIT_PREFIX);
  if (live?.kind === 'streaming' && live.label.startsWith(QUEUED_PREFIX))
    return view('offline', QUEUED_PREFIX);
  if (live?.kind === 'streaming' && live.label === RESPONDING_KEY) return view('write');
  return view('think');
}

export function chatMarkView(input: StatusMarkInput): StatusMarkView {
  const marked = statusMarkView(input);
  return marked.id === 'error' ? view('idle') : marked;
}

const ACTIVE: ReadonlySet<StatusMarkId> = new Set(['think', 'write', 'look', 'run', 'task']);

export function isActiveMark(id: StatusMarkId): boolean {
  return ACTIVE.has(id);
}
