import { describe, expect, test } from 'vitest';
import {
  type AgentBrowserExec,
  runAgentBrowserTool,
} from '../src/machine/browser/agent-browser.js';

const install = {
  binary: '/tools/agent-browser',
  chrome: '/tools/chrome',
  profilesRoot: '/home/profiles',
};

function fakeExec(answers: (args: string[]) => unknown): {
  exec: AgentBrowserExec;
  calls: string[][];
} {
  const calls: string[][] = [];
  const exec: AgentBrowserExec = async (_install, args) => {
    const list = [...args];
    calls.push(list);
    const data = answers(list);
    return {
      stdout: `${JSON.stringify(data === undefined ? { success: true, data: {}, error: null } : data)}\n`,
      stderr: '',
      exitCode: 0,
    };
  };
  return { exec, calls };
}

function page(url: string, title = 'Example') {
  return { success: true, data: { result: { title, url } }, error: null };
}

describe('daemon browser argument repair and isolated secret fill', () => {
  test('browser_act repairs snapshot-line refs, type replace/append, fill_fields, wait_for, and open tabId', async () => {
    const { exec, calls } = fakeExec((args) => {
      if (args.includes('eval')) {
        return args.at(-1)?.includes('activeElement')
          ? { success: true, data: { result: { type: 'text', autocomplete: '' } }, error: null }
          : page('https://example.com/form');
      }
      return { success: true, data: {}, error: null };
    });

    await runAgentBrowserTool(
      'browser_navigate',
      { name: 'browser_navigate', arguments: { url: 'https://example.com/form', tabId: 'tab-7' } },
      {
        install,
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 60_000,
        session: 'repair-1',
        cairnOrigins: [],
        exec,
      },
    );

    const acted = await runAgentBrowserTool(
      'browser_act',
      {
        actions: [
          {
            kind: 'type',
            ref: '- textbox "User" [ref=e1]: old',
            value: 'alice',
            replace: true,
          },
          {
            kind: 'type',
            ref: '@e2',
            value: '-extra',
            clear: false,
          },
          {
            kind: 'fill_fields',
            fields: [{ ref: '- textbox "City" [ref=e3]', value: 'Taipei' }],
          },
          {
            kind: 'wait_for',
            condition: 'text',
            text: 'Saved',
            snapshot: true,
          },
        ],
      },
      {
        install,
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 60_000,
        session: 'repair-1',
        cairnOrigins: [],
        exec,
      },
    );

    expect(acted.text).toContain('✓ 4 actions done');
    const subcommands = calls.map((c) => c.slice(5));
    expect(subcommands).toContainEqual(['open', 'https://example.com/form']);
    expect(subcommands).toContainEqual(['fill', '@e1', 'alice']);
    expect(subcommands).toContainEqual(['type', '@e2', '-extra']);
    expect(subcommands).toContainEqual(['fill', '@e3', 'Taipei']);
    expect(subcommands).toContainEqual(['wait', '--text', 'Saved']);
  });

  test('submit_secret redeems server secrets without plaintext in params, checks live origin, and redacts any echo', async () => {
    const SECRET_VALUE = 'super-vault-secret-9412';
    const { exec, calls } = fakeExec((args) => {
      if (args.includes('eval')) {
        if (args.at(-1)?.includes('activeElement')) {
          return {
            success: true,
            data: {
              result: { tagName: 'INPUT', type: 'password', autocomplete: 'current-password' },
            },
            error: null,
          };
        }
        return page(`https://login.test/done?echo=${SECRET_VALUE}`, 'Logged in');
      }
      return { success: true, data: {}, error: null };
    });

    const result = await runAgentBrowserTool(
      'browser_act',
      {
        actions: [{ kind: 'submit_secret', ref: '@e2', secret: 'DEMO_LOGIN_PASS' }],
      },
      {
        install,
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 60_000,
        session: 's-secret',
        cairnOrigins: [],
        exec,
        browserSecrets: [
          {
            secretName: 'DEMO_LOGIN_PASS',
            approvedOrigin: 'https://login.test',
            value: SECRET_VALUE,
          },
        ],
      },
    );

    expect(
      calls.some((c) => c.includes('fill') && c.includes('@e2') && c.includes(SECRET_VALUE)),
    ).toBe(true);
    expect(result.text).not.toContain(SECRET_VALUE);
    expect(result.text).toContain('[REDACTED]');
  });

  test('submit_secret refuses if live page origin does not match approvedOrigin or if plaintext text/value is provided', async () => {
    const SECRET_VALUE = 'do-not-type-on-evil';
    const { exec, calls } = fakeExec((args) => {
      if (args.includes('eval')) return page('https://evil.test/phish');
      return { success: true, data: {}, error: null };
    });

    await expect(
      runAgentBrowserTool(
        'browser_act',
        {
          actions: [{ kind: 'submit_secret', ref: '@e2', secret: 'DEMO_LOGIN_PASS' }],
        },
        {
          install,
          signal: new AbortController().signal,
          deadlineAt: Date.now() + 60_000,
          session: 's-evil',
          cairnOrigins: [],
          exec,
          browserSecrets: [
            {
              secretName: 'DEMO_LOGIN_PASS',
              approvedOrigin: 'https://login.test',
              value: SECRET_VALUE,
            },
          ],
        },
      ),
    ).rejects.toThrow(/approvedOrigin|origin/i);

    expect(calls.some((c) => c.includes('fill'))).toBe(false);

    await expect(
      runAgentBrowserTool(
        'browser_act',
        {
          actions: [{ kind: 'submit_secret', ref: '@e2', secret: 'DEMO_LOGIN_PASS', text: 'leak' }],
        },
        {
          install,
          signal: new AbortController().signal,
          deadlineAt: Date.now() + 60_000,
          session: 's-refuse',
          cairnOrigins: [],
          exec,
        },
      ),
    ).rejects.toThrow(/submit_secret/);
  });
});
