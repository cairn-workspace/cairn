import type { OarSessionRecordsResponse, StreamRecord } from '@cairn/shared';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ChiefStreamItem } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { OarApiError, type ReadOarSessionRecordsOptions } from '../src/oar/api.js';
import type {
  OarWorkerStreamController,
  OarWorkerStreamState,
} from '../src/oar/stream-controller.js';
import { displayItemOfStreamRecord } from '../src/oar/stream-model.js';
import { WorkerConversation } from '../src/oar/worker-conversation.js';
import { installPresenceDom } from './presence-dom.js';

interface Earlier {
  loading: boolean;
  failed: boolean;
  onLoad: () => void;
}
const shown: { stream: readonly ChiefStreamItem[]; hasEarlier: boolean; earlier: Earlier | null } = {
  stream: [],
  hasEarlier: false,
  earlier: null,
};

vi.mock('../src/coordinator/chief-conversation.js', () => ({
  ChiefConversation: ({
    chief,
    earlier,
  }: {
    chief: { stream: ChiefStreamItem[]; hasEarlier: boolean };
    earlier: Earlier;
  }) => {
    shown.stream = chief.stream;
    shown.hasEarlier = chief.hasEarlier;
    shown.earlier = earlier;
    return null;
  },
  ChiefScrollProvider: ({ children }: { children: ReactNode }) => children,
  useMentionGroups: () => ({ skills: [], files: [] }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
});

function record(
  sessionId: string,
  globalSeq: number,
  kind: StreamRecord['kind'],
  payload: unknown,
  runEpoch = 1,
): StreamRecord {
  return { sessionId, runEpoch, oarSeq: globalSeq, globalSeq, at: 1_797_600_000_000 + globalSeq, kind, payload };
}

const OLD = 'session-before-restart';
const OLDER = 'session-first-run';
const oldRun = [
  record(OLD, 1, 'user', { event: 'user_message', input: '调研豆包 CLI 接入方案' }),
  record(OLD, 2, 'tool', {
    name: 'call_mcp_tool',
    toolCallId: 'attach-1',
    phase: 'started',
    input: { ServerName: 'cairn', ToolName: 'attach_file' },
  }),
  record(OLD, 3, 'tool', {
    name: 'call_mcp_tool',
    toolCallId: 'ask-1',
    phase: 'started',
    input: { ServerName: 'cairn', ToolName: 'ask_user' },
  }),
  record(OLD, 4, 'assistant', { text: '已附上方案报告，并在卡片里列出待你拍板的选项。', messageId: 'm-4' }),
  record(OLD, 5, 'error', { failure: 'usage_limit', reason: 'Individual quota reached. Resets in 1h0m21s.' }, 2),
];

function page(
  sessionId: string,
  records: readonly StreamRecord[],
  nextBeforeSeq: number | null,
): OarSessionRecordsResponse {
  return {
    sessionId,
    records: [...records],
    checkpoint: null,
    latestGlobalSeq: records.at(-1)?.globalSeq ?? 0,
    nextBeforeSeq,
    summary: { subagentPaths: [] } as unknown as OarSessionRecordsResponse['summary'],
  };
}

function currentSession(hasOlder: boolean): OarWorkerStreamState {
  return {
    sessionId: 'session-now',
    status: 'live',
    afterSeq: 1,
    hasOlder,
    records: [],
    items: [
      displayItemOfStreamRecord(
        record('session-now', 1, 'user', { event: 'user_message', input: '接着把调研做完' }),
      ),
    ],
    error: null,
  };
}

async function openTask(
  current: OarWorkerStreamState,
  priorSessionIds: readonly string[],
  read: (sessionId: string, options: ReadOarSessionRecordsOptions) => Promise<OarSessionRecordsResponse>,
): Promise<{ currentLoadOlder: ReturnType<typeof vi.fn> }> {
  const currentLoadOlder = vi.fn(async () => {});
  const controller: OarWorkerStreamController = {
    getState: () => current,
    subscribe: () => () => {},
    sendInput: async () => ({ clientMessageId: 'echo' }),
    loadOlder: currentLoadOlder,
    close: () => {},
    dispose: () => {},
  };
  const { host } = installPresenceDom();
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(WorkerConversation, {
          sessionId: current.sessionId,
          priorSessionIds,
          readPriorRecords: read,
          draftScope: 'todo:task-175',
          createController: () => controller,
        }),
      }),
    );
  });
  await act(async () => {});
  return { currentLoadOlder };
}

function rows(): string[] {
  return shown.stream.map((row) =>
    row.kind === 'step'
      ? `step:${String((row.step as { title?: unknown }).title ?? '')}`
      : row.kind === 'robot'
        ? `reply:${row.markdown}`
        : row.kind === 'user'
          ? `user:${row.text}`
          : row.kind,
  );
}

async function loadEarlier(): Promise<void> {
  await act(async () => {
    shown.earlier?.onLoad();
  });
  await act(async () => {});
}

describe('a task restarted on a new session still shows what its earlier sessions did', () => {
  test('the earlier session’s attach and ask_user calls and its reply sit above the current session', async () => {
    const read = vi.fn(async (sessionId: string, options: ReadOarSessionRecordsOptions) => {
      if (sessionId === OLDER) throw new OarApiError(404, 'OAR session not found');
      return options.beforeSeq === undefined
        ? page(OLD, oldRun.slice(2), 3)
        : page(OLD, oldRun.slice(0, 2), null);
    });
    await openTask(currentSession(false), [OLDER, OLD], read);

    expect(read).toHaveBeenLastCalledWith(OLD, { viewKind: 'worker', limit: 200 });
    expect(rows()).toEqual([
      'step:call_mcp_tool',
      'reply:已附上方案报告，并在卡片里列出待你拍板的选项。',
      'user:接着把调研做完',
    ]);
    expect(shown.hasEarlier).toBe(true);

    await loadEarlier();
    expect(read).toHaveBeenLastCalledWith(OLD, { viewKind: 'worker', limit: 200, beforeSeq: 3 });
    expect(rows()).toEqual([
      'user:调研豆包 CLI 接入方案',
      'step:call_mcp_tool',
      'step:call_mcp_tool',
      'reply:已附上方案报告，并在卡片里列出待你拍板的选项。',
      'user:接着把调研做完',
    ]);

    await loadEarlier();
    expect(read).toHaveBeenLastCalledWith(OLDER, { viewKind: 'worker', limit: 200 });
    expect(shown.hasEarlier).toBe(false);
    expect(shown.earlier?.failed).toBe(false);
    expect(rows()).toHaveLength(5);
  });

  test('a quota resume on the same session keeps the attach and ask_user calls from before the limit', async () => {
    const resumed = [
      ...oldRun,
      record(OLD, 6, 'user', { control: 'prompt', input: 'Quota is back.', origin: { kind: 'automation', source: 'quota-resumed' } }, 3),
      record(OLD, 7, 'assistant', { text: '额度恢复后继续：报告已更新。', messageId: 'm-7' }, 3),
    ];
    const read = vi.fn(async () => page(OLD, [], null));
    await openTask(
      { ...currentSession(false), sessionId: OLD, items: resumed.map((entry) => displayItemOfStreamRecord(entry)) },
      [],
      read,
    );

    expect(read).not.toHaveBeenCalled();
    expect(rows()).toEqual([
      'user:调研豆包 CLI 接入方案',
      'step:call_mcp_tool',
      'step:call_mcp_tool',
      'reply:已附上方案报告，并在卡片里列出待你拍板的选项。',
      'note',
      'reply:额度恢复后继续：报告已更新。',
    ]);
  });

  test('earlier sessions wait until the current session has shown its own older pages', async () => {
    const read = vi.fn(async () => page(OLD, oldRun, null));
    const { currentLoadOlder } = await openTask(currentSession(true), [OLD], read);

    expect(read).not.toHaveBeenCalled();
    expect(rows()).toEqual(['user:接着把调研做完']);
    await loadEarlier();
    expect(currentLoadOlder).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });
});
