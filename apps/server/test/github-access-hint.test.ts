import { describe, expect, it } from 'vitest';
import {
  githubAccessHint,
  githubAppGrantHint,
  githubNoTokenHint,
  isGithubAppScopedToken,
} from '../src/lib/github-access-hint.js';

describe('lib/github-access-hint', () => {
  it('detects GitHub App installation and user tokens in isGithubAppScopedToken', () => {
    expect(isGithubAppScopedToken('ghs_install_123')).toBe(false);
    expect(isGithubAppScopedToken('ghu_user_123')).toBe(true);
    expect(isGithubAppScopedToken('ghp_classic_123')).toBe(false);
    expect(isGithubAppScopedToken(null)).toBe(false);
  });

  it('formats app grant hints and missing-token reasons', () => {
    expect(githubAppGrantHint('acme', 'app', 'https://github.com/apps/cairn')).toContain(
      'grant acme/app on GitHub (https://github.com/apps/cairn)',
    );
    expect(githubAppGrantHint('acme', 'app')).toMatch(/grant acme\/app on GitHub$/);

    expect(githubNoTokenHint('github-disconnected')).toContain('disconnected');
    expect(githubNoTokenHint('token-unreadable')).toContain('cannot be read');
    expect(githubNoTokenHint('no-github-connection')).toContain('no GitHub account is connected');
  });

  it('routes githubAccessHint across 401, missing token, app-scoped token, and PAT fallback', () => {
    expect(githubAccessHint({ owner: 'acme', repo: 'app', token: 'ghs_123' }, 401)).toContain(
      'token was rejected',
    );
    expect(
      githubAccessHint(
        { owner: 'acme', repo: 'app', token: null, tokenReason: 'token-unreadable' },
        404,
      ),
    ).toContain('cannot be read');
    expect(
      githubAccessHint(
        { owner: 'acme', repo: 'app', token: 'ghu_abc', installUrl: 'https://gh.test/install' },
        403,
      ),
    ).toContain('https://gh.test/install');
    expect(githubAccessHint({ owner: 'acme', repo: 'app', token: 'ghp_classic' }, 404)).toContain(
      'lacks access to acme/app',
    );
  });
});
