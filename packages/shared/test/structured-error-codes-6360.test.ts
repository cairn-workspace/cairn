import { describe, expect, test } from 'vitest';
import { MAIL_EVENT_LINE_PREFIX, mailSharedTranscript } from '../src/protocol/prompts.js';
import { taskShipSchema } from '../src/protocol/stream.js';
import {
  classifyRetryFailure,
  classifyStepFailure,
  RETRY_PARKED_MARK,
} from '../src/protocol/task-failure.js';

describe('issue #6360 structured error codes and shared prefixes', () => {
  test('taskShipSchema accepts structured reasonCode', () => {
    const parsed = taskShipSchema.parse({
      state: 'failed',
      target: 'cairn/task-1',
      reasonCode: 'direct_push_failed',
      reason: 'Custom localized message',
      at: Date.now(),
    });
    expect(parsed.reasonCode).toBe('direct_push_failed');
  });

  test('exports MAIL_EVENT_LINE_PREFIX and preserves event line in mailSharedTranscript', () => {
    expect(MAIL_EVENT_LINE_PREFIX).toBe('邮件事件 ');
    const wake = [
      '【邮件唤醒】收到新邮件',
      `${MAIL_EVENT_LINE_PREFIX}evt_1，账户 acc_1，外部编号 ext_1，规则 r_1。`,
      '【邮件原文 · 1】',
      '> secret body',
      '【邮件原文结束 · 1】',
    ].join('\n');
    const summary = mailSharedTranscript(wake);
    expect(summary).toContain(`${MAIL_EVENT_LINE_PREFIX}evt_1`);
    expect(summary).not.toContain('secret body');
  });

  test('classifyRetryFailure resolves structured [reason:<code>] tags independent of prose language', () => {
    const cases = [
      [
        'rate_limit_exhausted',
        `${RETRY_PARKED_MARK} [reason:rate_limit_exhausted]: 限流等待已耗尽`,
      ],
      ['window_exhausted', `${RETRY_PARKED_MARK} [reason:window_exhausted]: 重试窗口已结束`],
      ['retries_exhausted', `${RETRY_PARKED_MARK} [reason:retries_exhausted]: 自动重试已耗尽`],
      ['breaker', `${RETRY_PARKED_MARK} [reason:breaker]: 熔断器触发`],
      ['model_unavailable', `${RETRY_PARKED_MARK} [reason:model_unavailable]: 模型不可用`],
    ] as const;
    for (const [expected, text] of cases) {
      expect(classifyRetryFailure(text).reasonCode).toBe(expected);
    }
  });

  test('classifyStepFailure resolves structured [reason:<code>] tags independent of prose language', () => {
    expect(classifyStepFailure('[reason:model_unavailable] 模型不存在')).toBe('model_unavailable');
    expect(classifyStepFailure('[reason:quota] 额度不足')).toBe('quota');
    expect(classifyStepFailure('[reason:capacity] 服务繁忙')).toBe('capacity');
    expect(classifyStepFailure('[reason:disk] 磁盘已满')).toBe('disk');
    expect(classifyStepFailure('[reason:network] 连接中断')).toBe('network');
  });
});
