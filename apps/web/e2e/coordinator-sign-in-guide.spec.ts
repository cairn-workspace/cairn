import { expect, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';

const doubaoHost = (accounts: readonly Record<string, unknown>[]) => ({
  id: 'm1',
  teamId: 't1',
  name: 'tw-dev',
  hostname: 'tw-dev',
  kind: 'local',
  online: true,
  lastSeenAt: 1,
  latestCliVersion: null,
  enabledRuntimes: ['acp'],
  capabilities: {
    mcpServers: [],
    skills: [],
    accounts: { doubao: { activeAccountId: null, accounts } },
  },
});

const cases = [
  ['never signed in', [], undefined],
  [
    'kept an expired sign-in',
    [{ id: 'acc-old', label: '豆包账号', identity: '12345', state: 'expired', paused: false }],
    'acc-old',
  ],
] as const;

for (const [label, accounts, signInAgainAccountId] of cases) {
  test(`登录豆包 on the Coordinator's card starts the login at once when the host ${label}`, async ({
    page,
  }) => {
    const logins: unknown[] = [];
    await mockLive(
      page,
      { threads: [THREAD], messages: [], machines: [doubaoHost(accounts)] },
      (path, route, json) => {
        if (path === '/api/teams/t1/chief')
          return json({
            chief: {
              id: 'chief-u1-t1',
              userId: 'u1',
              teamId: 't1',
              agent: { agentId: 'agent-1' },
              lastTurnAt: null,
              createdAt: 0,
              tz: null,
            },
            agentActor: null,
            context: null,
            watches: [],
            wakes: [],
            outage: {
              reason: 'runtime-block',
              model: 'DeepSeek V4.1 Flash',
              retryAt: null,
              block: {
                reason: 'signed_out',
                machineId: 'm1',
                machineName: 'tw-dev',
                vendor: 'doubao',
                ...(signInAgainAccountId === undefined ? {} : { signInAgainAccountId }),
              },
            },
          });
        if (path === '/api/teams/t1/machines/m1/accounts/doubao/login') {
          logins.push(route.request().postDataJSON());
          return json({ loginId: 'login-1' });
        }
        if (path === '/api/teams/t1/machines/m1/accounts/logins/login-1')
          return json({ machineId: 'm1', vendor: 'doubao', loginId: 'login-1', state: 'starting' });
        return undefined;
      },
    );
    await page.goto('/app');
    const signIn = page.getByTestId('chief-turn-sign-in');
    await expect(signIn).toHaveText('登录豆包');
    await signIn.click();

    await expect.poll(() => logins).toEqual([
      signInAgainAccountId === undefined ? {} : { accountId: signInAgainAccountId },
    ]);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('登录豆包');
    await expect(dialog).not.toContainText('重新登录');
    await expect(page.getByTestId('account-login-start')).toHaveCount(0);
  });
}
