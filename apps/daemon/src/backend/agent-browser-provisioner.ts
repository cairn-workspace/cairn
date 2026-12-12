import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { redactSecrets } from '@cairn/shared';
import type { AgentBrowserInstall } from '../browser/agent-browser.js';
import {
  AGENT_BROWSER_TARGETS,
  type AgentBrowserTarget,
  CHROME_TARGETS,
  type ChromeTarget,
  createAgentBrowserManaged,
  createChromeManaged,
} from './agent-browser-managed.js';
import type { ManagedRuntime } from './managed-runtime.js';

const MAX_UNAVAILABLE_REASON_CHARS = 280;
const DEFAULT_RETRY_INITIAL_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 5 * 60_000;
const CALL_RETRY_COOLDOWN_MS = 1_000;

export interface AgentBrowserResolution {
  readonly install: AgentBrowserInstall | null;
  readonly unavailableReason: string | null;
}

export interface AgentBrowserProvisionStartOptions {
  readonly signal?: AbortSignal;
  readonly onChange?: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
}

export interface AgentBrowserProvisionerOptions {
  readonly profilesRoot: string;
  readonly cairnHome?: string;
  readonly autoInstall?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
  readonly retryInitialMs?: number;
  readonly retryMaxMs?: number;
  readonly platform?: string;
  readonly arch?: string;
  readonly homeDir?: string;
  readonly pathExists?: (path: string) => boolean;
  readonly systemChromePath?: string | null;
  readonly browserBaseUrl?: string;
  readonly chromeBaseUrl?: string;
  readonly browserTargets?: Readonly<Record<string, AgentBrowserTarget>>;
  readonly chromeTargets?: Readonly<Record<string, ChromeTarget>>;
  readonly browserManaged?: ManagedRuntime;
  readonly chromeManaged?: ManagedRuntime;
}

export interface AgentBrowserProvisioner {
  resolve(): AgentBrowserResolution;
  start(options?: AgentBrowserProvisionStartOptions): void;
  retryNow(respectCooldown?: boolean): void;
  stop(): void;
}

export function defaultSystemChromeCandidates(
  platform: string,
  homeDir: string = homedir(),
): readonly string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      join(homeDir, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    ];
  }
  if (platform === 'linux') {
    return [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
  }
  return [];
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== '' ? trimmed : undefined;
}

function sanitizeUnavailableReason(raw: string, fallback: string): string {
  const redacted = String(redactSecrets(raw).value).replace(/\s+/g, ' ').trim();
  if (redacted === '') return fallback;
  return redacted.length <= MAX_UNAVAILABLE_REASON_CHARS
    ? redacted
    : `${redacted.slice(0, MAX_UNAVAILABLE_REASON_CHARS - 1)}…`;
}

function runningUnderVitest(
  env: NodeJS.ProcessEnv = process.env,
  globals: Record<string, unknown> = globalThis as Record<string, unknown>,
): boolean {
  return (
    env.VITEST !== undefined ||
    env.VITEST_WORKER_ID !== undefined ||
    env.VITEST_POOL_ID !== undefined ||
    '__vitest_worker__' in globals
  );
}

export function shouldAutoInstallAgentBrowser(input: {
  readonly autoInstall?: boolean;
  readonly hasCustomResolver: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly inVitest?: boolean;
}): boolean {
  if (input.hasCustomResolver) return false;
  if (input.autoInstall !== undefined) return input.autoInstall;
  const env = input.env ?? process.env;
  if (env.CAIRN_AGENT_BROWSER_AUTO_INSTALL === '1') return true;
  if (env.CAIRN_AGENT_BROWSER_AUTO_INSTALL === '0') return false;
  return !(input.inVitest ?? runningUnderVitest(env));
}

function resolutionSignature(resolution: AgentBrowserResolution): string {
  return resolution.install !== null
    ? `ready:${resolution.install.binary}:${resolution.install.chrome}`
    : `unready:${resolution.unavailableReason ?? ''}`;
}

/**
 * Owns asynchronous installation, exponential backoff retries, and readiness probing for
 * managed `agent-browser` + Chrome for Testing binaries, decoupled from tool execution.
 */
export function createAgentBrowserProvisioner(
  options: AgentBrowserProvisionerOptions,
): AgentBrowserProvisioner {
  const cairnHome = options.cairnHome ?? dirname(options.profilesRoot);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const homeDir = options.homeDir ?? homedir();
  const pathExists = options.pathExists ?? existsSync;
  const platformKey = `${platform}-${arch}`;
  const browserTargets = options.browserTargets ?? AGENT_BROWSER_TARGETS;
  const chromeTargets = options.chromeTargets ?? CHROME_TARGETS;
  const browserTargetSupported = browserTargets[platformKey] !== undefined;
  const chromeTargetSupported = chromeTargets[platformKey] !== undefined;
  const autoInstallEnabled = shouldAutoInstallAgentBrowser({
    autoInstall: options.autoInstall,
    hasCustomResolver: false,
  });

  let activeFetchImpl: typeof fetch = options.fetchImpl ?? fetch;
  let activeLog: (message: string) => void = options.log ?? (() => {});

  const browserManaged =
    options.browserManaged ??
    createAgentBrowserManaged({
      cairnHome,
      platform,
      arch,
      targets: browserTargets,
      ...(options.browserBaseUrl !== undefined ? { baseUrl: options.browserBaseUrl } : {}),
      fetchImpl: (input, init) => activeFetchImpl(input, init),
      log: (message) => activeLog(message),
    });

  const chromeManaged =
    options.chromeManaged ??
    createChromeManaged({
      cairnHome,
      platform,
      arch,
      targets: chromeTargets,
      ...(options.chromeBaseUrl !== undefined ? { baseUrl: options.chromeBaseUrl } : {}),
      fetchImpl: (input, init) => activeFetchImpl(input, init),
      log: (message) => activeLog(message),
    });

  const listeners = new Set<() => void>();
  const initialRetryMs = Math.max(10, options.retryInitialMs ?? DEFAULT_RETRY_INITIAL_MS);
  const maxRetryMs = Math.max(initialRetryMs, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
  let retryDelayMs = initialRetryMs;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let installingTarget: 'agent-browser' | 'chrome-for-testing' | null = null;
  let browserFailure: string | null = null;
  let chromeFailure: string | null = null;
  let attemptInFlight = false;
  let lastAttemptFinishedAt = 0;
  let stopped = false;
  let lastSignature: string | undefined;

  const fallbackChromePath = (): string => {
    if (options.systemChromePath !== undefined) return options.systemChromePath ?? '';
    for (const candidate of defaultSystemChromeCandidates(platform, homeDir)) {
      if (pathExists(candidate)) return candidate;
    }
    return '';
  };

  const resolve = (): AgentBrowserResolution => {
    const envBinary = nonEmptyEnv(process.env.AGENT_BROWSER_BINARY);
    const binary = envBinary ?? browserManaged.current()?.binPath;
    const envChrome = nonEmptyEnv(process.env.AGENT_BROWSER_EXECUTABLE_PATH);
    const chrome = envChrome ?? chromeManaged.current()?.binPath ?? fallbackChromePath();
    const browserReady = binary !== undefined && binary !== '' && pathExists(binary);
    const chromeReady = chrome !== '' && pathExists(chrome);
    if (browserReady && chromeReady) {
      return {
        install: { binary, chrome, profilesRoot: options.profilesRoot },
        unavailableReason: null,
      };
    }
    if (!browserReady) {
      if (envBinary !== undefined) {
        return {
          install: null,
          unavailableReason: sanitizeUnavailableReason(
            `AGENT_BROWSER_BINARY does not exist: ${envBinary}`,
            'agent-browser is not installed on this computer',
          ),
        };
      }
      if (installingTarget === 'agent-browser' || browserManaged.status().phase === 'updating') {
        return { install: null, unavailableReason: 'Installing agent-browser…' };
      }
      const err = browserFailure ?? browserManaged.lastError();
      if (err !== null) {
        return {
          install: null,
          unavailableReason: sanitizeUnavailableReason(
            `agent-browser install failed: ${err}`,
            'agent-browser install failed',
          ),
        };
      }
      return {
        install: null,
        unavailableReason: 'agent-browser is not installed on this computer',
      };
    }
    if (envChrome !== undefined) {
      return {
        install: null,
        unavailableReason: sanitizeUnavailableReason(
          `AGENT_BROWSER_EXECUTABLE_PATH does not exist: ${envChrome}`,
          'Chrome is not installed on this computer',
        ),
      };
    }
    if (installingTarget === 'chrome-for-testing' || chromeManaged.status().phase === 'updating') {
      return { install: null, unavailableReason: 'Installing Chrome for Testing…' };
    }
    const err = chromeFailure ?? chromeManaged.lastError();
    if (err !== null) {
      return {
        install: null,
        unavailableReason: sanitizeUnavailableReason(
          `Chrome install failed: ${err}`,
          'Chrome install failed',
        ),
      };
    }
    return {
      install: null,
      unavailableReason: 'Chrome is not installed on this computer',
    };
  };

  const notifyIfChanged = (): void => {
    const next = resolutionSignature(resolve());
    if (next === lastSignature) return;
    lastSignature = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  };

  const clearRetryTimer = (): void => {
    if (retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const scheduleRetry = (): void => {
    if (stopped || retryTimer !== undefined) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, maxRetryMs);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!stopped) void runAttempt();
    }, delay);
    retryTimer.unref?.();
  };

  const runAttempt = async (): Promise<void> => {
    if (!autoInstallEnabled || stopped || attemptInFlight) return;
    clearRetryTimer();
    attemptInFlight = true;
    let shouldRetry = false;
    try {
      const envBinary = nonEmptyEnv(process.env.AGENT_BROWSER_BINARY);
      if (envBinary === undefined) {
        if (!browserTargetSupported) {
          browserFailure = `no pinned agent-browser build for ${platformKey}`;
          notifyIfChanged();
          return;
        }
        if (browserManaged.current() === null) {
          installingTarget = 'agent-browser';
          notifyIfChanged();
        }
        const installedBrowser = await browserManaged.update();
        if (installedBrowser === null && browserManaged.current() === null) {
          installingTarget = null;
          browserFailure =
            browserManaged.lastError() ?? 'agent-browser installation did not complete';
          shouldRetry = true;
          notifyIfChanged();
          return;
        }
        browserFailure = null;
      }

      if (stopped) return;

      const envChrome = nonEmptyEnv(process.env.AGENT_BROWSER_EXECUTABLE_PATH);
      if (envChrome === undefined) {
        const fallbackChrome = fallbackChromePath();
        const hasSystemChrome = fallbackChrome !== '' && pathExists(fallbackChrome);
        if (!chromeTargetSupported) {
          installingTarget = null;
          if (!hasSystemChrome) {
            chromeFailure = `no pinned Chrome for Testing build for ${platformKey}`;
          }
          notifyIfChanged();
          return;
        }
        installingTarget =
          chromeManaged.current() === null && !hasSystemChrome ? 'chrome-for-testing' : null;
        notifyIfChanged();
        const installedChrome = await chromeManaged.update();
        installingTarget = null;
        if (installedChrome === null && chromeManaged.current() === null && !hasSystemChrome) {
          chromeFailure =
            chromeManaged.lastError() ?? 'Chrome for Testing installation did not complete';
          shouldRetry = true;
          notifyIfChanged();
          return;
        }
        chromeFailure = null;
        notifyIfChanged();
      } else {
        installingTarget = null;
        notifyIfChanged();
      }

      retryDelayMs = initialRetryMs;
    } catch (error) {
      installingTarget = null;
      const detail = error instanceof Error ? error.message : String(error);
      if (browserManaged.current() === null) browserFailure = detail;
      else chromeFailure = detail;
      shouldRetry = true;
      notifyIfChanged();
    } finally {
      installingTarget = null;
      attemptInFlight = false;
      lastAttemptFinishedAt = Date.now();
      if (shouldRetry && !stopped) {
        scheduleRetry();
      }
    }
  };

  return {
    resolve,
    start(startOpts) {
      if (options.fetchImpl === undefined && startOpts?.fetchImpl !== undefined) {
        activeFetchImpl = startOpts.fetchImpl;
      }
      if (options.log === undefined && startOpts?.log !== undefined) {
        activeLog = startOpts.log;
      }
      const onChange = startOpts?.onChange;
      if (onChange !== undefined) listeners.add(onChange);
      if (startOpts?.signal !== undefined) {
        if (startOpts.signal.aborted) {
          stopped = true;
          clearRetryTimer();
          if (onChange !== undefined) listeners.delete(onChange);
          return;
        }
        startOpts.signal.addEventListener(
          'abort',
          () => {
            stopped = true;
            clearRetryTimer();
            if (onChange !== undefined) listeners.delete(onChange);
          },
          { once: true },
        );
      }
      stopped = false;
      if (!autoInstallEnabled) return;
      lastSignature ??= resolutionSignature(resolve());
      void runAttempt();
    },
    retryNow(respectCooldown = false) {
      if (!autoInstallEnabled || stopped || attemptInFlight) return;
      if (respectCooldown && Date.now() - lastAttemptFinishedAt < CALL_RETRY_COOLDOWN_MS) return;
      void runAttempt();
    },
    stop() {
      stopped = true;
      clearRetryTimer();
      listeners.clear();
    },
  };
}
