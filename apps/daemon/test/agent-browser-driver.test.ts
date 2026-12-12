import { writeFileSync } from 'node:fs';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { describe, expect, test } from 'vitest';
import {
  type AgentBrowserExec,
  AgentBrowserUnavailable,
  agentBrowserActionPlan,
  clearInputValues,
  runAgentBrowserTool,
  secretField,
} from '../src/browser/agent-browser.js';
import { ComputerRefusal } from '../src/browser/refusal.js';

const install = {
  binary: '/tools/agent-browser',
  chrome: '/tools/chrome',
  profilesRoot: '/home/profiles',
};

interface Recorded {
  args: string[];
}

function fake(answers: (args: string[]) => unknown): { exec: AgentBrowserExec; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const exec: AgentBrowserExec = async (_install, args) => {
    const list = [...args];
    calls.push({ args: list });
    const data = answers(list);
    return {
      stdout: `${JSON.stringify(data === undefined ? { success: true, data: {}, error: null } : data)}\n`,
      stderr: '',
      exitCode: 0,
    };
  };
  return { exec, calls };
}

function page(url: string, title = 'Example'): unknown {
  return { success: true, data: { result: { title, url } }, error: null };
}

const ok = { success: true, data: {}, error: null };

function run(
  tool: Parameters<typeof runAgentBrowserTool>[0],
  params: Record<string, unknown>,
  session: string,
  exec: AgentBrowserExec,
  cairnOrigins: readonly string[] = [],
) {
  return runAgentBrowserTool(tool, params, {
    install,
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 60_000,
    session,
    cairnOrigins,
    exec,
  });
}

describe('agent browser driver', () => {
  test('each Cairn thread gets its own headless session with its own profile', async () => {
    const { exec, calls } = fake((args) => {
      if (args.includes('eval'))
        return args.at(-1)?.includes('title')
          ? page('https://a.test/')
          : { success: true, data: { result: [] }, error: null };
      return ok;
    });
    await run('browser_navigate', { url: 'https://a.test/' }, 'thread-1', exec);
    await run('browser_navigate', { url: 'https://a.test/' }, 'thread-2', exec);
    const sessions = calls.map((call) => call.args[1]);
    expect(new Set(sessions).size).toBe(2);
    expect(sessions[0]).toBe(agentBrowserSessionName('thread-1'));
    expect(calls[0]?.args.slice(2, 4)).toEqual(['--profile', `/home/profiles/${sessions[0]}`]);
    expect(calls.every((call) => !call.args.includes('--headed'))).toBe(true);
  });

  test('a sign-in page stays in the headless session and points the agent at request_takeover', async () => {
    const { exec, calls } = fake((args) =>
      args.includes('eval')
        ? args.at(-1)?.includes('title')
          ? page('https://bank.test/')
          : { success: true, data: { result: ['password'] }, error: null }
        : ok,
    );
    const opened = await run(
      'browser_navigate',
      { url: 'https://bank.test/', handoff: 'signin' },
      'thread-h',
      exec,
    );
    expect(opened.text).toContain('[login form: password]');
    expect(opened.text).not.toContain('visible browser window');
    expect(calls.every((call) => !call.args.includes('--headed'))).toBe(true);
    expect(calls.some((call) => call.args.at(-1) === 'close')).toBe(false);
  });

  test('Cairn itself is never opened', async () => {
    const { exec, calls } = fake(() => ok);
    await expect(
      run('browser_navigate', { url: 'http://127.0.0.1:8787/app' }, 'thread-c', exec, [
        'http://127.0.0.1:8787',
      ]),
    ).rejects.toBeInstanceOf(ComputerRefusal);
    expect(calls).toHaveLength(0);
  });

  test('a password or one-time code field is never typed into', async () => {
    const { exec, calls } = fake((args) => {
      if (args.includes('eval')) {
        return args.at(-1)?.includes('activeElement')
          ? { success: true, data: { result: { type: 'password', autocomplete: '' } }, error: null }
          : page('https://a.test/');
      }
      return ok;
    });
    await expect(
      run(
        'browser_act',
        { actions: [{ kind: 'fill', ref: '@e2', text: 'hunter2' }] },
        'thread-p',
        exec,
      ),
    ).rejects.toThrow(/password or one-time code field; hand .* with request_takeover/);
    expect(calls.some((call) => call.args.includes('fill'))).toBe(false);
    expect(secretField('text', 'one-time-code')).toBe(true);
    expect(() => agentBrowserActionPlan([{ kind: 'unknown_action', ref: '@e1' }])).toThrow(
      /does not support/,
    );
  });

  test('a snapshot reports the login form and never echoes typed values', async () => {
    const { exec } = fake((args) => {
      if (args.includes('snapshot')) {
        return {
          success: true,
          data: { snapshot: '- textbox "Search" [ref=e1]: secret123\n- textbox [ref=e2]' },
          error: null,
        };
      }
      if (args.includes('eval')) {
        const script = args.at(-1) ?? '';
        if (script.includes('title')) return page('https://a.test/');
        if (script.includes('innerText'))
          return { success: true, data: { result: 'Welcome' }, error: null };
        return { success: true, data: { result: ['password'] }, error: null };
      }
      return ok;
    });
    const result = await run('browser_snapshot', {}, 'thread-s', exec);
    expect(result.loginForm?.signals).toEqual(['password']);
    expect(result.text).not.toContain('secret123');
    expect(result.text).toContain('[page text]\nWelcome');
    expect(clearInputValues('- textbox "Q" [ref=e1]: x')).toBe(
      '- textbox "Q" [ref=e1]: [value cleared]',
    );
  });

  test('browser_snapshot with screenshot returns the visible page as an image', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const { exec } = fake((args) => {
      if (args.includes('screenshot')) {
        writeFileSync(args.at(-1) ?? '', jpeg);
        return { success: true, data: { path: args.at(-1) }, error: null };
      }
      if (args.includes('snapshot'))
        return { success: true, data: { snapshot: '- heading "Hi" [ref=e1]' }, error: null };
      if (args.includes('eval')) {
        const script = args.at(-1) ?? '';
        if (script.includes('title')) return page('https://a.test/');
        return { success: true, data: { result: [] }, error: null };
      }
      return ok;
    });
    const result = await run('browser_snapshot', { screenshot: true }, 'thread-shot', exec);
    expect(result.text).toContain('heading "Hi"');
    expect(result.images).toEqual([{ data: jpeg.toString('base64'), mimeType: 'image/jpeg' }]);
  });

  test('a browser that cannot start is reported as not ready, not as a page failure', async () => {
    const exec: AgentBrowserExec = async () => ({
      stdout: '',
      stderr: 'spawn failed',
      exitCode: 1,
    });
    await expect(
      run('browser_navigate', { url: 'https://a.test/' }, 'thread-u', exec),
    ).rejects.toBeInstanceOf(AgentBrowserUnavailable);
  });

  test('a stale ref tells the model to take a fresh snapshot', async () => {
    const { exec } = fake((args) => {
      if (args.includes('eval')) return page('https://a.test/');
      if (args.includes('click')) return { success: false, data: null, error: 'Unknown ref: e99' };
      return ok;
    });
    await expect(
      run('browser_act', { actions: [{ kind: 'click', ref: '@e99' }] }, 'thread-r', exec),
    ).rejects.toThrow(/fresh browser_snapshot/);
  });
});
