import { gitReceiptStreamPayload } from '@cairn/shared';
import { expect, test } from '@playwright/test';
import { mockLive, PROJECT, sessionRecordsBody, TASK, THREAD } from './chief-home-mock';

const SESSION = TASK.latestBuildId;

test('the session page inspector has localized tabs, back nav, and wired diff/shell data', async ({
  page,
}) => {
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [TASK], projects: [PROJECT] },
    (path, route, json) => {
      if (path === `/api/oar/sessions/${SESSION}/records`)
        return json(
          sessionRecordsBody(
            SESSION,
            [
              {
                sessionId: SESSION,
                runEpoch: 1,
                oarSeq: 0,
                at: 1_700_000_000_000,
                globalSeq: 1,
                kind: 'tool',
                payload: gitReceiptStreamPayload({
                  branch: 'lane/s261-demo',
                  headSha: 'a'.repeat(40),
                  ahead: 1,
                  files: ['apps/web/src/oar/worker-stream-page.tsx'],
                  pushed: true,
                  reason: null,
                }),
              },
            ],
            route,
          ),
        );
      if (path === `/api/oar/sessions/${SESSION}`)
        return json({
          session: {
            id: SESSION,
            teamId: 't1',
            kind: 'worker',
            runtime: 'claude',
            runtimeSessionId: null,
            machineId: 'mac-mini',
            status: 'active',
            runEpoch: 1,
            nextGlobalSeq: 2,
            epochCursors: {},
            checkpointEveryRecords: 10,
            disposeAfterIdleMs: null,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            closedAt: null,
          },
        });
      return undefined;
    },
  );
  await page.goto(`/oar/sessions/${SESSION}`);
  await expect(page.getByTestId('oar-worker-back-link')).toHaveAttribute('href', '/oar/sessions');
  await page.getByTestId('oar-worker-inspector-toggle').click();

  const tablist = page.getByTestId('oar-inspector-tablist');
  await expect(tablist.getByRole('tab')).toHaveText(['变更', '预览', '终端', '视口']);
  await expect(page.getByTestId('oar-inspector-tab-tasks')).toHaveCount(0);
  await expect(page.getByTestId('oar-inspector-tab-memory')).toHaveCount(0);
  await expect(page.getByTestId('oar-inspector-tab-diff')).toHaveAttribute('aria-selected', 'true');
  const diffPanel = page.getByTestId('oar-inspector-diff-panel');
  await expect(diffPanel).toBeVisible();
  await expect(diffPanel).toContainText('变更文件');
  await expect(diffPanel).toContainText('worker-stream-page.tsx');
  await expect(diffPanel).not.toContainText('No changed files');

  await page.getByTestId('oar-inspector-tab-preview').click();
  await expect(page.getByTestId('oar-inspector-preview-panel')).toContainText('暂无交付物版本');

  await page.getByTestId('oar-inspector-tab-shell').click();
  const shellPanel = page.getByTestId('oar-inspector-shell-panel');
  await expect(shellPanel).toContainText('手动终端');
  await expect(shellPanel).toContainText('显示原始终端');

  await page.getByTestId('oar-inspector-tab-viewport').click();
  await expect(page.getByTestId('oar-inspector-viewport-panel')).toContainText(
    '当前会话暂无视口画面',
  );
  await expect(page.getByTestId('oar-inspector-memory-tasks-panel')).toHaveCount(0);
});

test('the sessions list page localizes all statuses and provides a back link to /app', async ({
  page,
}) => {
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [TASK], projects: [PROJECT] },
    (path, _route, json) => {
      if (path === '/api/oar/sessions') {
        const base = {
          teamId: 't1',
          kind: 'worker',
          runtime: 'claude',
          runtimeSessionId: null,
          machineId: 'mac-mini',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 10,
          disposeAfterIdleMs: null,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          closedAt: null,
        };
        return json({
          sessions: [
            { ...base, id: 'sess-rate', status: 'rate_limited' },
            { ...base, id: 'sess-approval', status: 'waiting_approval' },
            { ...base, id: 'sess-stopping', status: 'stopping' },
          ],
        });
      }
      return undefined;
    },
  );
  await page.goto('/oar/sessions');
  await expect(page.getByTestId('oar-sessions-back-link')).toHaveAttribute('href', '/app');
  const panel = page.getByTestId('oar-sessions-panel');
  await expect(panel).toContainText('已限流');
  await expect(panel).toContainText('等待批准');
  await expect(panel).toContainText('正在停止');
  await expect(panel).not.toContainText('rate_limited');
  await expect(panel).not.toContainText('waiting_approval');
});
