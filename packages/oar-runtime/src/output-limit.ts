import type { RawEvent } from '@botiverse/oar';

export const OUTPUT_LIMIT_REASON =
  '模型单次回复超出输出上限被截断，这一轮已停止。可以把任务拆小，或换一个模型再试。';

export function outputLimitStop(record: RawEvent): string | undefined {
  if (record.kind !== 'frame' || record.agentPath.length !== 0) return undefined;
  const native = record.body.native;
  if (typeof native !== 'object' || native === null) return undefined;
  const { type, message } = native as { type?: unknown; message?: unknown };
  if (type !== 'message_end' || typeof message !== 'object' || message === null) return undefined;
  const { role, stopReason } = message as { role?: unknown; stopReason?: unknown };
  return role === 'assistant' && stopReason === 'length' ? OUTPUT_LIMIT_REASON : undefined;
}
