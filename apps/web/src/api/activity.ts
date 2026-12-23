import type { StepActivity } from '@cairn/shared';
import type { TVars } from '../i18n/translate.js';

type Listener = () => void;

const current = new Map<string, StepActivity>();
const listeners = new Set<Listener>();

function emit(): void {
  for (const l of listeners) l();
}

export const activityStore = {
  set(conversationId: string, activity: StepActivity): void {
    current.set(conversationId, activity);
    emit();
  },
  clear(conversationId: string): void {
    if (current.delete(conversationId)) emit();
  },
  get(conversationId: string): StepActivity | null {
    return current.get(conversationId) ?? null;
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

const COORDINATOR_TOOL_ACTIVITY_LABELS: Readonly<Record<string, string>> = {
  read_attachment: '正在查看附件…',
  attach_file: '正在准备附件…',
  dispatch_task: '正在派发任务…',
  inspect_task: '正在查看任务进度…',
  steer_task: '正在向运行中的任务补充指令…',
  stop_task: '正在停止任务…',
  ship_task: '正在提交任务变更…',
  memory_search: '正在检索记忆…',
  memory_write: '正在记录记忆…',
  read_repo_file: '正在查看项目文件…',
  list_repo_tree: '正在查看项目目录…',
  ask_user: '正在整理问题…',
  automations: '正在处理定时任务…',
  list_models: '正在查看可用模型…',
  create_skill: '正在整理技能…',
};

export function activityLabel(activity: StepActivity): { label: string; vars?: TVars } {
  switch (activity.phase) {
    case 'preparing':
      return { label: '准备工作区…' };
    case 'starting':
      return { label: '正在连接模型…' };
    case 'thinking':
      return { label: '模型思考中…' };
    case 'responding':
      return { label: '模型输出中…' };
    case 'tool': {
      const toolName = activity.tool ?? 'tool';
      const friendly = COORDINATOR_TOOL_ACTIVITY_LABELS[toolName];
      if (friendly !== undefined) return { label: friendly };
      return { label: '正在执行工具：{n}', vars: { n: toolName } };
    }
    case 'retrying':
      return { label: '正在自动重试（第 {n} 次）…', vars: { n: activity.attempt ?? 1 } };
    case 'compacting':
      return { label: '正在压缩上下文…' };
    case 'awaiting_model':
      return { label: '等待模型响应…' };
  }
}
