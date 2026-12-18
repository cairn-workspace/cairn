import { visibleChiefMessageText } from '@cairn/shared';
import type { ChiefStreamItem } from '../fixtures/records.js';

interface WorkerAttachMessage {
  id: string;
  role: 'system' | 'user' | 'assistant';
  content: unknown;
  createdAt: number;
  projectId?: string | null;
}

export function workerAttachItemOf(message: WorkerAttachMessage): ChiefStreamItem | null {
  if (message.role !== 'assistant' || !message.id.startsWith('worker-attach-')) return null;
  const visible = visibleChiefMessageText(message);
  if (visible === null) return null;
  return {
    kind: 'robot',
    markdown: visible.text,
    seconds: '',
    id: message.id,
    createdAt: message.createdAt,
    ...(message.projectId === undefined ? {} : { projectId: message.projectId }),
  };
}
