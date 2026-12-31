import type { SecretBox } from '@cairn/shared';
import { afterEach, expect, test, vi } from 'vitest';
import * as app from '../src/integrations/github-app-token.js';
import {
  autonomousCredential,
  autonomousToken,
  githubReadToken,
  githubReadTokenAccess,
} from '../src/integrations/github-autonomous-token.js';
import * as connection from '../src/integrations/github-connection.js';
import type { AppToken, UserToken } from '../src/lib/github-token.js';
import { loadConfig } from '../src/system/config.js';
import { openMemoryDb } from './test-db.js';

const repo = { owner: 'octo', repo: 'alpha' };
afterEach(() => vi.restoreAllMocks());

test('each resolver requests the narrowest policy for its use', async () => {
  const db = openMemoryDb();
  const provider = vi.spyOn(app, 'appTokenOrNull').mockResolvedValue('fake-app' as AppToken);
  await githubReadToken({ db }, 'team', repo);
  await autonomousToken({ db }, 'team', repo);
  expect(provider.mock.calls.map((call) => call[4])).toEqual(['server-read', 'server-write']);
  expect(provider.mock.calls.map((call) => call[2])).toEqual([false, false]);
});

test('autonomous resolver prefers App and records only safe fallback context', async () => {
  const db = openMemoryDb();
  const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const user = vi.spyOn(connection, 'teamUserToken').mockResolvedValue({
    token: 'fake-user' as UserToken,
    box: {} as SecretBox,
    expiresAt: 1_900_000_000_000,
  });
  const provider = vi.spyOn(app, 'appTokenOrNull').mockResolvedValue('fake-app' as AppToken);
  const deps = { db };
  expect(await autonomousToken(deps, 'team', repo)).toBe('fake-app');
  expect(user).not.toHaveBeenCalled();
  provider.mockImplementation(async (input) => {
    input.onReason?.({ ...repo, reason: 'repo-not-installed' });
    return null;
  });
  expect(await autonomousToken(deps, 'team', repo)).toBe('fake-user');
  expect(user).toHaveBeenLastCalledWith(deps, 'team', { minimumValidityMs: 300_000 });
  expect(
    await autonomousToken(deps, 'team', repo, false, 300_000, { forceUserRefresh: true }),
  ).toBe('fake-user');
  expect(user).toHaveBeenLastCalledWith(deps, 'team', {
    minimumValidityMs: 300_000,
    forceRefresh: true,
  });
  expect(log).toHaveBeenCalledWith(
    'github write unattributed',
    expect.objectContaining({
      ...repo,
      reason: 'repo-not-installed',
      callSite: expect.any(String),
    }),
  );
  expect(JSON.stringify(log.mock.calls).includes('fake-user')).toBe(false);
  expect(await autonomousCredential(deps, 'team', repo)).toEqual({
    token: 'fake-user',
    expiresAt: 1_900_000_000_000,
  });
  user.mockResolvedValue({ reason: 'no-github-connection' });
  expect(await autonomousToken(deps, 'team', repo)).toBeNull();
  expect(await autonomousCredential(deps, 'team', repo)).toBeNull();
});

test.each([autonomousToken, githubReadToken])(
  'resolved config socket is used and explicit null overrides environment: %s',
  async (resolve) => {
    const db = openMemoryDb();
    vi.stubEnv('CAIRN_APP_TOKEN_SOCKET', '/environment.sock');
    vi.stubEnv('CAIRN_GITHUB_APP_SLUG', 'cairnwright');
    vi.stubEnv('CAIRN_GITHUB_APP_BOT_ID', '347615582');
    const provider = vi.spyOn(app, 'appTokenOrNull').mockResolvedValue('fake-app' as AppToken);
    try {
      const config = loadConfig({ authToken: null, githubAppTokenSocket: '/config.sock' });
      await resolve({ db, githubAppTokenSocket: config.githubAppTokenSocket }, 'team', repo);
      expect(provider.mock.calls.at(-1)?.[0].config.githubAppTokenSocket).toBe('/config.sock');
      await resolve({ db, githubAppTokenSocket: null }, 'team', repo);
      expect(provider.mock.calls.at(-1)?.[0].config.githubAppTokenSocket).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test('githubReadTokenAccess returns App token directly and falls back to teamUserToken when unavailable', async () => {
  const db = openMemoryDb();
  const provider = vi.spyOn(app, 'appTokenOrNull').mockResolvedValue('fake-app' as AppToken);
  const teamUser = vi
    .spyOn(connection, 'teamUserToken')
    .mockResolvedValue({ token: 'fake-user' as UserToken, box: {} as SecretBox, expiresAt: null });
  expect(await githubReadTokenAccess({ db }, 'team', repo)).toEqual({
    token: 'fake-app',
    reason: null,
  });
  expect(provider.mock.calls[0]?.[2]).toBe(false);
  expect(teamUser).not.toHaveBeenCalled();

  provider.mockResolvedValue(null);
  expect(await githubReadTokenAccess({ db }, 'team', repo)).toEqual({
    token: 'fake-user',
    reason: null,
  });
  expect(teamUser).toHaveBeenCalledTimes(1);

  teamUser.mockResolvedValue({ reason: 'no-github-connection' });
  expect(await githubReadTokenAccess({ db }, 'team', repo)).toEqual({
    token: null,
    reason: 'no-github-connection',
  });
});
