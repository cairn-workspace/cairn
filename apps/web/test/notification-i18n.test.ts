import { SERVER_NOTICE_REASONS, type NotificationRecord, type ServerNotice } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { notificationDisplayFor } from '../src/api/notification-display.js';
import { localeSyncAction } from '../src/i18n/locale.js';

const HAN = /[\p{Script=Han}]/u;

function record(overrides: Partial<NotificationRecord>): NotificationRecord {
  return {
    teamId: 'team-1',
    userId: 'user-1',
    type: 'quota_wait',
    entityId: 'todo-1',
    entityRef: { title: 'Checkout flow', projectId: 'project-1', seqNum: 1 },
    agent: { name: 'Cairn', avatarUrl: null },
    snippet: null,
    notice: null,
    id: 'user-1:todo-1',
    readAt: null,
    createdAt: 1,
    channels: ['in_app'],
    ...overrides,
  };
}

describe('notification display in the viewer language', () => {
  it('maps structured notice to the viewer language and keeps legacy snippet', () => {
    const notice: ServerNotice = {
      kind: 'server_notice',
      parts: [
        { reason: 'quota_wait_quota', vars: { provider: 'Anthropic' } },
        { reason: 'no_machine_no_runner', vars: { minutes: '12' } },
      ],
    };
    const structured = record({ notice, snippet: 'Anthropic 额度空：任务挂起等额度' });
    const en = notificationDisplayFor(structured, 'en');
    expect(en.title).toBe('Checkout flow');
    expect(en.body).not.toMatch(HAN);
    expect(en.body).toContain('out of quota');
    expect(en.body).toContain('12 min');
    expect(SERVER_NOTICE_REASONS).not.toContain('watchdog_gate_block');
    expect(en.href).toBe('/app?project=project-1&thread=todo-1');

    const zh = notificationDisplayFor(structured, 'zh');
    expect(zh.body).toMatch(HAN);

    const legacy = notificationDisplayFor(
      record({ notice: null, snippet: 'stored prose from an older row' }),
      'en',
    );
    expect(legacy.body).toBe('stored prose from an older row');

    const review = notificationDisplayFor(
      record({ type: 'build_review', snippet: 'ready' }),
      'en',
    );
    expect(review.body).toBe('Checkout flow · ready');
    expect(review.title).toBe('Build needs review');
  });

  it('unknown reason and missing variables fall back to the snippet', () => {
    const unknown = {
      kind: 'server_notice',
      parts: [{ reason: 'from_a_newer_server' }],
    } as unknown as ServerNotice;
    expect(
      notificationDisplayFor(record({ notice: unknown, snippet: 'fallback text' }), 'en').body,
    ).toBe('fallback text');

    const missingVar = notificationDisplayFor(
      record({
        notice: {
          kind: 'server_notice',
          parts: [{ reason: 'quota_wait_quota', vars: {} }],
        },
      }),
      'en',
    );
    expect(missingVar.body).toContain('{provider}');

    const chief = notificationDisplayFor(
      record({ type: 'chief_message', entityRef: { title: 'Release', projectId: null, seqNum: null } }),
      'en',
    );
    expect(chief.title).toBe('Release');
  });
});

describe('locale sync between the server setting and this client', () => {
  it('uses the server locale when set and seeds null only once', () => {
    expect(localeSyncAction(null, 'en')).toBe('seed');
    expect(localeSyncAction(undefined, 'zh')).toBe('seed');
    expect(localeSyncAction('en', 'en')).toBe('none');
    expect(localeSyncAction('en', 'zh')).toBe('adopt');
    expect(localeSyncAction('zh', 'en')).toBe('adopt');
  });
});
