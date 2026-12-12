import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BRAND } from '@cairn/shared';
import { toolInstallRoot } from '../runtime-homes.js';
import {
  createManagedRuntime,
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
  type ManagedRuntime,
  type ManagedRuntimeChannel,
  type ManagedRuntimeOptions,
  type ManagedRuntimeRelease,
  runVersionValidation,
  safeFetch,
} from './managed-runtime.js';

const exec = promisify(execFile);

export const AGENT_BROWSER_VERSION = '0.41.2';
export const CHROME_FOR_TESTING_VERSION = '158.0.8127.88';

const AGENT_BROWSER_BASE = `https://github.com/vercel-labs/agent-browser/releases/download/v${AGENT_BROWSER_VERSION}`;
const CHROME_BASE = `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_FOR_TESTING_VERSION}`;

export interface AgentBrowserTarget {
  asset: string;
  sha256: string;
  binary: string;
}

export const AGENT_BROWSER_TARGETS: Readonly<Record<string, AgentBrowserTarget>> = {
  'darwin-arm64': {
    asset: 'agent-browser-darwin-arm64',
    sha256: '19680f06cf87d0095c318a2e80bea6b71523d95d3b651cd18d81885cd182477a',
    binary: 'agent-browser',
  },
  'darwin-x64': {
    asset: 'agent-browser-darwin-x64',
    sha256: 'fc55608c2222650e6e0d0154f9edebd203b63bf853b85d22240bfbddbb006ea1',
    binary: 'agent-browser',
  },
  'linux-x64': {
    asset: 'agent-browser-linux-x64',
    sha256: 'c4351f3802ffa5254d8c69f20a52e2fcf56925c6016fcf4203db25a07d811379',
    binary: 'agent-browser',
  },
  'win32-x64': {
    asset: 'agent-browser-win32-x64.exe',
    sha256: 'c2eadee7b67e326dfff02d5dd51a16ce7673eb165699d134b3ea5f05b4a7a9d0',
    binary: 'agent-browser.exe',
  },
};

export interface ChromeTarget {
  platform: string;
  sha256: string;
  binary: string;
}

export const CHROME_TARGETS: Readonly<Record<string, ChromeTarget>> = {
  'darwin-arm64': {
    platform: 'mac-arm64',
    sha256: '6caf16b007aafaf6d4a4db252262be8ebbf0d91a2af005257e388996dbe463d6',
    binary: 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  },
  'darwin-x64': {
    platform: 'mac-x64',
    sha256: '4529a2bdbea10cf69f79b8b0ff43a5a23e8dc8b033da85cbe873afb81855579a',
    binary: 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  },
  'linux-x64': {
    platform: 'linux64',
    sha256: '59e3b43f8b3aaa292238fbdcfb36a93127debd53e212510dcdc2cc8812b4b57e',
    binary: 'chrome',
  },
  'win32-x64': {
    platform: 'win64',
    sha256: 'fda73ca9ffc7f02c5c85165cb472152540a76a7cecd8ec11314ea781e4454109',
    binary: 'chrome.exe',
  },
};

export function agentBrowserSupported(platform: string, arch: string): boolean {
  const key = `${platform}-${arch}`;
  return AGENT_BROWSER_TARGETS[key] !== undefined && CHROME_TARGETS[key] !== undefined;
}

export function agentBrowserInstallRoot(cairnHome: string, name: string): string {
  return toolInstallRoot(cairnHome, name);
}

export interface AgentBrowserManagedOptions extends Omit<ManagedRuntimeOptions, 'root'> {
  root?: string;
  cairnHome?: string;
  platform?: string;
  arch?: string;
  baseUrl?: string;
  targets?: Readonly<Record<string, AgentBrowserTarget>>;
}

export interface ChromeManagedOptions extends Omit<ManagedRuntimeOptions, 'root'> {
  root?: string;
  cairnHome?: string;
  platform?: string;
  arch?: string;
  baseUrl?: string;
  targets?: Readonly<Record<string, ChromeTarget>>;
}

interface PinnedRelease<T> extends ManagedRuntimeRelease {
  target: T;
}

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function createAgentBrowserManaged(
  options: AgentBrowserManagedOptions = {},
): ManagedRuntime {
  const home = options.cairnHome ?? join(homedir(), BRAND.homeDirName);
  const root = options.root ?? agentBrowserInstallRoot(home, 'agent-browser');
  const key = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
  const baseUrl = options.baseUrl ?? AGENT_BROWSER_BASE;
  const target = (options.targets ?? AGENT_BROWSER_TARGETS)[key] ?? null;

  const channel: ManagedRuntimeChannel<PinnedRelease<AgentBrowserTarget>> = {
    id: 'agent-browser',
    defaultArgs: [],
    async resolveRelease() {
      if (target === null) return null;
      return { version: AGENT_BROWSER_VERSION, url: `${baseUrl}/${target.asset}`, target };
    },
    async stage(release, stagingDir, ctx) {
      const response = await safeFetch(ctx.fetchImpl, release.url, {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: MAX_DOWNLOAD_BYTES,
      });
      if (!response.ok) throw new Error(`agent-browser download: HTTP ${response.status}`);
      const archiveSha256 = sha256Of(response.bytes);
      if (archiveSha256 !== release.target.sha256)
        throw new Error('agent-browser download checksum mismatch');
      const binDir = join(stagingDir, 'bin');
      mkdirSync(binDir);
      const binPath = join(binDir, release.target.binary);
      writeFileSync(binPath, response.bytes);
      chmodSync(binPath, 0o755);
      return { binRelPath: join('bin', release.target.binary), args: [], archiveSha256 };
    },
    launchFor: (binPath, args) => ({ command: binPath, args: [...args] }),
    validate: (staged) => runVersionValidation(staged.binPath, ['--version'], staged.version),
  };

  return createManagedRuntime(channel, { ...options, root, updateChecksEnabled: () => false });
}

export function createChromeManaged(options: ChromeManagedOptions = {}): ManagedRuntime {
  const home = options.cairnHome ?? join(homedir(), BRAND.homeDirName);
  const root = options.root ?? agentBrowserInstallRoot(home, 'chrome-for-testing');
  const platform = options.platform ?? process.platform;
  const key = `${platform}-${options.arch ?? process.arch}`;
  const baseUrl = options.baseUrl ?? CHROME_BASE;
  const target = (options.targets ?? CHROME_TARGETS)[key] ?? null;

  const channel: ManagedRuntimeChannel<PinnedRelease<ChromeTarget>> = {
    id: 'chrome-for-testing',
    defaultArgs: [],
    async resolveRelease() {
      if (target === null) return null;
      return {
        version: CHROME_FOR_TESTING_VERSION,
        url: `${baseUrl}/${target.platform}/chrome-${target.platform}.zip`,
        target,
      };
    },
    async stage(release, stagingDir, ctx) {
      const response = await safeFetch(ctx.fetchImpl, release.url, {
        timeoutMs: 10 * 60_000,
        maxBytes: MAX_DOWNLOAD_BYTES,
      });
      if (!response.ok) throw new Error(`chrome for testing download: HTTP ${response.status}`);
      const archiveSha256 = sha256Of(response.bytes);
      if (archiveSha256 !== release.target.sha256)
        throw new Error('chrome for testing download checksum mismatch');
      const archive = join(stagingDir, 'chrome.zip');
      writeFileSync(archive, response.bytes);
      if (platform === 'win32')
        await exec('tar', ['-xf', archive, '-C', stagingDir], { timeout: 300_000 });
      else await exec('unzip', ['-q', archive, '-d', stagingDir], { timeout: 300_000 });
      rmSync(archive, { force: true });
      const relative = join(`chrome-${release.target.platform}`, release.target.binary);
      const binPath = join(stagingDir, relative);
      if (!existsSync(binPath) || !lstatSync(binPath).isFile())
        throw new Error('chrome for testing archive holds no browser binary');
      chmodSync(binPath, 0o755);
      return { binRelPath: relative, args: [], archiveSha256 };
    },
    launchFor: (binPath, args) => ({ command: binPath, args: [...args] }),
    async validate(staged) {
      try {
        const answer = await exec(staged.binPath, ['--version'], { timeout: 30_000 });
        return String(answer.stdout).includes(staged.version)
          ? { ok: true }
          : { ok: false, reason: 'chrome for testing does not report the pinned version' };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          reason: `chrome for testing does not report the pinned version (${detail})`,
        };
      }
    },
  };

  return createManagedRuntime(channel, { ...options, root, updateChecksEnabled: () => false });
}
