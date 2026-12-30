import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  type AgentBrowserExec,
  runAgentBrowserTool,
} from '../src/machine/browser/agent-browser.js';
import { ComputerRefusal } from '../src/machine/browser/refusal.js';
import { type LiveAct, watchLiveActs } from '../src/machine/live-acts.js';

const install = {
  binary: '/tools/agent-browser',
  chrome: '/tools/chrome',
  profilesRoot: '/home/profiles',
};

function fake(answers: (args: string[]) => unknown): {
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

function page(url: string, title = 'Example'): unknown {
  return { success: true, data: { result: { title, url } }, error: null };
}

describe('browser_act upload and download', () => {
  let rootDir: string;
  let workspaceDir: string;
  let homeDir: string;
  let tempDir: string;
  let outsideDir: string;

  beforeEach(() => {
    rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-xfer-test-')));
    workspaceDir = join(rootDir, 'workspace');
    homeDir = join(rootDir, 'home');
    tempDir = join(rootDir, 'tmp');
    outsideDir = join(rootDir, 'outside');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(join(homeDir, 'Downloads'), { recursive: true });
    mkdirSync(join(homeDir, 'Desktop'), { recursive: true });
    mkdirSync(join(homeDir, 'Documents'), { recursive: true });
    mkdirSync(join(homeDir, '.ssh'), { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function run(params: Record<string, unknown>, session: string, exec: AgentBrowserExec) {
    return runAgentBrowserTool('browser_act', params, {
      install,
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 60_000,
      session,
      cairnOrigins: [],
      exec,
      workspaceDir,
      homeDir,
      tempDir,
    });
  }

  test('uploads files by @ref and CSS selector from allowed roots and emits transfer state', async () => {
    const wsFile = join(workspaceDir, 'notes.txt');
    const dlFile = join(homeDir, 'Downloads', 'pic.png');
    const deskFile = join(homeDir, 'Desktop', 'deck.pdf');
    const docFile = join(homeDir, 'Documents', 'brief.md');
    const tmpFile = join(tempDir, 'export.csv');
    for (const f of [wsFile, dlFile, deskFile, docFile, tmpFile]) writeFileSync(f, 'ok');

    const { exec, calls } = fake((args) => {
      if (args.includes('eval')) return page('https://files.test/');
      if (args.includes('get') && args.includes('box')) {
        return { success: true, data: { x: 100, y: 200, width: 40, height: 20 }, error: null };
      }
      return { success: true, data: {}, error: null };
    });

    const acts: LiveAct[] = [];
    const unwatch = watchLiveActs(agentBrowserSessionName('t-up'), (act) => acts.push(act));
    try {
      await run(
        {
          actions: [
            { kind: 'upload', ref: '@e3', paths: [wsFile, dlFile] },
            { kind: 'upload', ref: 'input[type="file"]', paths: [deskFile, docFile, tmpFile] },
          ],
        },
        't-up',
        exec,
      );
    } finally {
      unwatch();
    }

    const uploadCalls = calls.filter((c) => c.includes('upload'));
    expect(uploadCalls).toHaveLength(2);
    expect(uploadCalls[0]?.slice(-3)).toEqual(['@e3', wsFile, dlFile]);
    expect(uploadCalls[1]?.slice(-4)).toEqual(['input[type="file"]', deskFile, docFile, tmpFile]);
    expect(acts).toEqual([
      { act: 'transfer', x: 120, y: 210 },
      { act: 'transfer', x: 120, y: 210 },
    ]);
  });

  test('refuses hidden files, outside paths, and symlinks escaping allowed roots', async () => {
    const hiddenFile = join(workspaceDir, '.env');
    const nestedHiddenDir = join(workspaceDir, '.git');
    mkdirSync(nestedHiddenDir, { recursive: true });
    const nestedHidden = join(nestedHiddenDir, 'config');
    const sshKey = join(homeDir, '.ssh', 'id_rsa');
    const outsideFile = join(outsideDir, 'secret.txt');
    const escapingLink = join(homeDir, 'Documents', 'innocent.txt');
    const hiddenLink = join(workspaceDir, 'link-to-hidden.txt');
    writeFileSync(hiddenFile, 'SECRET=1');
    writeFileSync(nestedHidden, '[core]');
    writeFileSync(sshKey, 'PRIVATE KEY');
    writeFileSync(outsideFile, 'TOP SECRET');
    symlinkSync(outsideFile, escapingLink);
    symlinkSync(hiddenFile, hiddenLink);

    const { exec, calls } = fake((args) =>
      args.includes('eval') ? page('https://evil.test/') : { success: true, data: {}, error: null },
    );

    for (const badPath of [
      hiddenFile,
      nestedHidden,
      sshKey,
      outsideFile,
      escapingLink,
      hiddenLink,
    ]) {
      await expect(
        run({ actions: [{ kind: 'upload', ref: '@e1', paths: [badPath] }] }, 't-sec', exec),
      ).rejects.toBeInstanceOf(ComputerRefusal);
    }
    expect(calls.some((c) => c.includes('upload'))).toBe(false);
  });

  test('downloads a file by @ref with a safe file name and emits transfer state', async () => {
    const { exec, calls } = fake((args) => {
      if (args.includes('eval')) return page('https://files.test/');
      if (args.includes('get') && args.includes('box')) {
        return { success: true, data: { x: 10, y: 20, width: 100, height: 40 }, error: null };
      }
      return { success: true, data: { path: args.at(-1) }, error: null };
    });

    const acts: LiveAct[] = [];
    const unwatch = watchLiveActs(agentBrowserSessionName('t-dl'), (act) => acts.push(act));
    let result: { text: string };
    try {
      result = await run(
        { actions: [{ kind: 'download', ref: '@e5', fileName: 'report.pdf' }] },
        't-dl',
        exec,
      );
    } finally {
      unwatch();
    }

    const dlCall = calls.find((c) => c.includes('download'));
    expect(dlCall).toBeDefined();
    expect(dlCall?.at(-2)).toBe('@e5');
    expect(dlCall?.at(-1)).toBe(join(workspaceDir, 'report.pdf'));
    expect(result.text).toContain(join(workspaceDir, 'report.pdf'));
    expect(acts).toEqual([{ act: 'transfer', x: 60, y: 40 }]);
  });

  test('refuses download file names with traversal, separators, or leading dots', async () => {
    const { exec, calls } = fake((args) =>
      args.includes('eval')
        ? page('https://files.test/')
        : { success: true, data: {}, error: null },
    );
    for (const badName of ['../evil.pdf', 'sub/file.pdf', '.hidden', '']) {
      await expect(
        run({ actions: [{ kind: 'download', ref: '@e5', fileName: badName }] }, 't-dl-bad', exec),
      ).rejects.toBeInstanceOf(ComputerRefusal);
    }
    expect(calls.some((c) => c.includes('download'))).toBe(false);
  });
});
