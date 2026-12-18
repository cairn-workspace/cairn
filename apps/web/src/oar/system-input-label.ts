import type { SystemInputSource } from '@cairn/shared';

const SYSTEM_INPUT_LABEL: Record<SystemInputSource, string> = {
  'worktree-boundary': '已提醒任务只在自己的工作区内操作',
  'quota-resumed': '额度已恢复，任务继续',
  'quota-switched': '已换用其他模型，任务继续',
  'main-catch-up': '开始接上最新主干',
  ship: '开始合并',
  other: 'Cairn 发给任务的提示',
};

export function systemInputLabel(source: string | null): string {
  return source !== null && Object.hasOwn(SYSTEM_INPUT_LABEL, source)
    ? SYSTEM_INPUT_LABEL[source as SystemInputSource]
    : SYSTEM_INPUT_LABEL.other;
}
