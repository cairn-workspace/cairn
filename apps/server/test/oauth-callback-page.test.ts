import { describe, expect, test } from 'vitest';
import type { AppContext } from '../src/system/context.js';
import { githubAuthFake } from './fakes/github-auth.js';
import { bootServer } from './helpers.js';

const CLIENT = { clientId: 'cid-test', clientSecret: 'cs-test' };
const ORIGIN = 'http://localhost:8787';
const OCTO = { id: 1, login: 'octocat', name: null };

function bootGithub() {
  const gh = githubAuthFake({ user: OCTO });
  const s = bootServer({
    oauthClient: CLIENT,
    oauthFetch: gh.fetch as AppContext['oauthFetch'],
    githubFetch: gh.fetch,
  });
  return { s, gh };
}

async function authorizeGithub(s: ReturnType<typeof bootServer>) {
  const res = await s.app.request(`/api/teams/${s.team.id}/github/oauth/authorize`, {
    method: 'POST',
    headers: { origin: ORIGIN },
  });
  const body = (await res.json()) as { authorizationUrl: string };
  const url = new URL(body.authorizationUrl);
  return url.searchParams.get('state') ?? '';
}

describe('GET /api/oauth/callback minimal HTML completion page', () => {
  test('renders 200 escaped HTML completion page on GitHub OAuth success instead of 302 web redirect', async () => {
    const { s, gh } = bootGithub();
    try {
      const state = await authorizeGithub(s);
      const code = gh.issueAuthCode(undefined, { scope: 'read:user,repo' });
      const res = await s.app.request(
        `/api/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { redirect: 'manual' },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('x-cairn-oauth-status')).toBe('connected');
      expect(res.headers.get('x-cairn-oauth-kind')).toBe('github-connection');
      const html = await res.text();
      expect(html).toContain('<!doctype html>');
      expect(html).toContain('data-oauth-status="connected"');
      expect(html).toContain('cairn://');
      expect(html).not.toContain(code);
      const grant = [...gh.grants.keys()].at(-1);
      expect(html).not.toContain(String(grant));
    } finally {
      s.dispose();
    }
  });

  test('renders 400 HTML completion page on unregistered state with clear reason', async () => {
    const { s } = bootGithub();
    try {
      const res = await s.app.request('/api/oauth/callback?code=c1&state=bogus', {
        redirect: 'manual',
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('x-cairn-oauth-status')).toBe('error');
      expect(res.headers.get('x-cairn-oauth-reason')).toBe('state');
      const html = await res.text();
      expect(html).toContain('data-oauth-status="error"');
      expect(html).toContain('data-oauth-reason="state"');
      expect(html.toLowerCase()).toContain('expired');
    } finally {
      s.dispose();
    }
  });

  test('never reflects raw untrusted error or error_description HTML on denied callback', async () => {
    const { s } = bootGithub();
    try {
      const state = await authorizeGithub(s);
      const xssError = '<script>alert("xss")</script>';
      const xssDesc = '<img src=x onerror=alert(1)>';
      const res = await s.app.request(
        `/api/oauth/callback?${new URLSearchParams({
          error: xssError,
          error_description: xssDesc,
          state,
        })}`,
        { redirect: 'manual' },
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('x-cairn-oauth-status')).toBe('error');
      expect(res.headers.get('x-cairn-oauth-reason')).toBe('denied');
      const html = await res.text();
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img ');
      expect(html).toContain('&lt;script&gt;');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    } finally {
      s.dispose();
    }
  });
});
