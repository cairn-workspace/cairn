import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ensureAgentBrowserSession } from '../src/machine/browser/agent-browser.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('ensureAgentBrowserSession', () => {
  const install = {
    binary: 'agent-browser',
    chrome: '/usr/bin/chrome',
    profilesRoot: '/tmp/profiles',
  };

  test('reuses an already-open session without launching a new browser', async () => {
    const socketDir = mkdtempSync(join(tmpdir(), 'ab-ensure-'));
    dirs.push(socketDir);
    const scope = 'chief:machine-m1';
    const name = agentBrowserSessionName(scope);
    writeFileSync(join(socketDir, `${name}.stream`), '41234\n');
    writeFileSync(join(socketDir, `${name}.pid`), `${process.pid}\n`);

    const exec = vi.fn();
    const res = await ensureAgentBrowserSession({
      session: scope,
      install,
      socketDir,
      signal: new AbortController().signal,
      exec,
    });
    expect(res).toEqual({ ok: true, session: name });
    expect(exec).not.toHaveBeenCalled();
  });

  test('opens about:blank when no session is running and propagates errors', async () => {
    const socketDir = mkdtempSync(join(tmpdir(), 'ab-ensure-'));
    dirs.push(socketDir);
    const scope = 'chief:machine-m2';
    const name = agentBrowserSessionName(scope);

    const execOk = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '{}', stderr: '' });
    const ok = await ensureAgentBrowserSession({
      session: scope,
      install,
      socketDir,
      signal: new AbortController().signal,
      exec: execOk,
    });
    expect(ok).toEqual({ ok: true, session: name });
    expect(execOk).toHaveBeenCalledWith(
      install,
      ['--session', name, '--profile', `/tmp/profiles/${name}`, '--json', 'open', 'about:blank'],
      expect.objectContaining({ timeoutMs: 25_000 }),
    );

    const execFail = vi.fn().mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'no chrome' });
    const fail = await ensureAgentBrowserSession({
      session: scope,
      install,
      socketDir,
      signal: new AbortController().signal,
      exec: execFail,
    });
    expect(fail).toEqual({ ok: false, error: 'no chrome' });
  });
});
