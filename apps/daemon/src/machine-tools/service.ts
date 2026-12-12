import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  AGENT_BROWSER_OWNER_CONTROL_REFUSED,
  computerRemoteTools,
  type MachineTool,
  redactSecrets,
} from '@cairn/shared';
import {
  AGENT_BROWSER_TARGETS,
  type AgentBrowserTarget,
  CHROME_TARGETS,
  type ChromeTarget,
  createAgentBrowserManaged,
  createChromeManaged,
} from '../backend/agent-browser-managed.js';
import type { ManagedRuntime } from '../backend/managed-runtime.js';
import {
  type AgentBrowserInstall,
  type AgentBrowserRunOptions,
  type BrowserToolName,
  type BrowserToolResult,
  runAgentBrowserTool,
} from '../browser/agent-browser.js';
import { agentBrowserScopeOfScreen } from '../browser/agent-browser-stream.js';
import {
  CuaDriverMcpClient,
  isCuaDriverToolName,
  listCuaDriverMachineTools,
} from '../desktop/cua-driver-mcp.js';
import { probeDesktop, resolveCuaDriverBinary } from '../desktop/desktop-stream.js';
import { resolveLinuxDisplay } from '../desktop/linux-desktop-install.js';

const MACHINE_BROWSER_TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_act'] as const;
const MACHINE_TOOL_TIMEOUT_MS = 120_000;
const MAX_UNAVAILABLE_REASON_CHARS = 280;
const DEFAULT_RETRY_INITIAL_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 5 * 60_000;
const CALL_RETRY_COOLDOWN_MS = 1_000;

const DESCRIPTIONS: Record<BrowserToolName, string> = {
  browser_navigate:
    "Open an http(s) URL in this computer's agent browser. The page stays open in the scoped browser session for later snapshot and action calls.",
  browser_snapshot:
    'Read the current page as an accessibility tree followed by page text. Use it before acting; pass a selector or @ref to read one section in full.',
  browser_act:
    'Perform ordered page actions such as click, fill, type, press, hover, select and scroll using fresh refs from browser_snapshot.',
};

export interface MachineToolResolution {
  readonly install: AgentBrowserInstall | null;
  readonly unavailableReason: string | null;
}

export interface MachineDesktopToolResolution {
  readonly binary: string | null;
  readonly platform: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly embeddedSocket?: string;
  readonly unavailableReason: string | null;
}

export type MachineToolOutcome =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: 'tool_not_ready' | 'owner_holds_control' | 'tool_failed';
      readonly message: string;
    };

export interface MachineToolProvisionStartOptions {
  readonly signal?: AbortSignal;
  readonly onChange?: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
}

export interface MachineToolService {
  list(): MachineTool[];
  call(
    name: string,
    args: Record<string, unknown>,
    ctx: { scopeKey: string; signal: AbortSignal },
  ): Promise<MachineToolOutcome>;
  hostTools(ctx: { scopeKey: string; signal: AbortSignal }): HostToolDefinition[];
  setOwnerControlProbe(probe: () => boolean): void;
  startProvisioning?(options?: MachineToolProvisionStartOptions): void;
  retryProvisioning?(): void;
  close?(): Promise<void>;
}

export interface MachineToolServiceOptions {
  readonly serverUrl: string;
  readonly profilesRoot: string;
  readonly cairnHome?: string;
  readonly resolveInstall?: () => MachineToolResolution;
  readonly resolveDesktop?: () => MachineDesktopToolResolution;
  readonly mcpClient?: CuaDriverMcpClient;
  readonly run?: (
    name: BrowserToolName,
    args: Record<string, unknown>,
    options: AgentBrowserRunOptions,
  ) => Promise<BrowserToolResult>;
  readonly autoInstall?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
  readonly retryInitialMs?: number;
  readonly retryMaxMs?: number;
  readonly platform?: string;
  readonly arch?: string;
  readonly systemChromePath?: string | null;
  readonly browserBaseUrl?: string;
  readonly chromeBaseUrl?: string;
  readonly browserTargets?: Readonly<Record<string, AgentBrowserTarget>>;
  readonly chromeTargets?: Readonly<Record<string, ChromeTarget>>;
  readonly browserManaged?: ManagedRuntime;
  readonly chromeManaged?: ManagedRuntime;
}

function toolInputSchema(name: BrowserToolName): Record<string, unknown> {
  const tool = computerRemoteTools({ takeover: false }).find(
    (candidate) => candidate.name === name,
  );
  const parameters = tool?.parameters;
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new Error(`shared browser tool ${name} has no object input schema`);
  }
  const schema = structuredClone(parameters) as Record<string, unknown>;
  if (name === 'browser_snapshot') {
    const properties = schema.properties;
    if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
      delete (properties as Record<string, unknown>).screenshot;
    }
  }
  return schema;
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

function resolutionSignature(resolution: MachineToolResolution): string {
  return resolution.install !== null
    ? `ready:${resolution.install.binary}:${resolution.install.chrome}`
    : `unready:${resolution.unavailableReason ?? ''}`;
}

interface DefaultInstallController {
  resolve(): MachineToolResolution;
  start(options?: MachineToolProvisionStartOptions): void;
  retryNow(respectCooldown?: boolean): void;
}

function createDefaultInstallController(
  options: MachineToolServiceOptions,
): DefaultInstallController {
  const cairnHome = options.cairnHome ?? dirname(options.profilesRoot);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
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

  const fallbackChromePath = (): string =>
    options.systemChromePath !== undefined
      ? (options.systemChromePath ?? '')
      : existsSync('/usr/bin/google-chrome')
        ? '/usr/bin/google-chrome'
        : '';

  const resolve = (): MachineToolResolution => {
    const envBinary = nonEmptyEnv(process.env.AGENT_BROWSER_BINARY);
    const binary = envBinary ?? browserManaged.current()?.binPath;
    const envChrome = nonEmptyEnv(process.env.AGENT_BROWSER_EXECUTABLE_PATH);
    const chrome = envChrome ?? chromeManaged.current()?.binPath ?? fallbackChromePath();
    const browserReady = binary !== undefined && binary !== '' && existsSync(binary);
    const chromeReady = chrome !== '' && existsSync(chrome);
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
        const hasSystemChrome = fallbackChrome !== '' && existsSync(fallbackChrome);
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
  };
}

function defaultResolveDesktop(cairnHome?: string): () => MachineDesktopToolResolution {
  return () => {
    const platform = process.platform;
    const env = process.env;
    const bin = resolveCuaDriverBinary({
      platform,
      env,
      ...(cairnHome !== undefined ? { cairnHome } : {}),
    });
    const desktop = probeDesktop({
      platform,
      env,
      ...(cairnHome !== undefined ? { cairnHome } : {}),
      cuaBinary: bin,
    });
    const resolvedDisplay =
      platform === 'linux' && (env.DISPLAY === undefined || env.DISPLAY === '')
        ? resolveLinuxDisplay(env)
        : undefined;
    const effectiveEnv = resolvedDisplay !== undefined ? { ...env, DISPLAY: resolvedDisplay } : env;
    if (bin !== null && desktop.ready) {
      return {
        binary: bin,
        platform,
        env: effectiveEnv,
        ...(env.CUA_DRIVER_EMBEDDED === '1' && typeof env.CUA_DRIVER_SOCKET === 'string'
          ? { embeddedSocket: env.CUA_DRIVER_SOCKET }
          : {}),
        unavailableReason: null,
      };
    }
    return {
      binary: null,
      platform,
      env: effectiveEnv,
      unavailableReason:
        desktop.detail ??
        (desktop.reason !== undefined
          ? `desktop driver unavailable (${desktop.reason})`
          : 'cua-driver is not ready on this computer'),
    };
  };
}

function outcomeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return String(redactSecrets(raw).value).slice(0, 4000) || 'machine tool failed';
}

export function createMachineToolService(options: MachineToolServiceOptions): MachineToolService {
  let controller: DefaultInstallController | null = null;
  let resolveInstall: () => MachineToolResolution;
  if (options.resolveInstall !== undefined) {
    resolveInstall = options.resolveInstall;
  } else {
    const defaultController = createDefaultInstallController(options);
    controller = defaultController;
    resolveInstall = () => defaultController.resolve();
  }
  const resolveDesktop = options.resolveDesktop ?? defaultResolveDesktop(options.cairnHome);
  const run = options.run ?? runAgentBrowserTool;
  const ownedMcp = options.mcpClient === undefined;
  const mcpClient = options.mcpClient ?? new CuaDriverMcpClient();
  let ownerControlProbe: () => boolean = () => false;

  const list = (): MachineTool[] => {
    const resolution = resolveInstall();
    const browserTools: MachineTool[] = MACHINE_BROWSER_TOOLS.map((name) => ({
      name,
      description: DESCRIPTIONS[name],
      inputSchema: toolInputSchema(name),
      ready: resolution.install !== null,
      ...(resolution.install === null && resolution.unavailableReason !== null
        ? { unavailableReason: resolution.unavailableReason }
        : {}),
    }));
    const desktopRes = resolveDesktop();
    const cuaTools = listCuaDriverMachineTools({
      ready: desktopRes.binary !== null,
      unavailableReason: desktopRes.unavailableReason,
    });
    return [...browserTools, ...cuaTools];
  };

  const call = async (
    name: string,
    args: Record<string, unknown>,
    ctx: { scopeKey: string; signal: AbortSignal },
  ): Promise<MachineToolOutcome> => {
    const isBrowser = MACHINE_BROWSER_TOOLS.includes(name as BrowserToolName);
    const isCua = !isBrowser && isCuaDriverToolName(name);
    if (!isBrowser && !isCua) {
      return { ok: false, reason: 'tool_failed', message: 'unknown tool' };
    }
    if (isBrowser) {
      const resolution = resolveInstall();
      if (resolution.install === null) {
        controller?.retryNow(true);
        return {
          ok: false,
          reason: 'tool_not_ready',
          message: resolution.unavailableReason ?? 'machine tool is not ready',
        };
      }
      if (ownerControlProbe()) {
        return {
          ok: false,
          reason: 'owner_holds_control',
          message: AGENT_BROWSER_OWNER_CONTROL_REFUSED,
        };
      }
      try {
        const result = await run(name as BrowserToolName, args, {
          install: resolution.install,
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(MACHINE_TOOL_TIMEOUT_MS)]),
          deadlineAt: Date.now() + MACHINE_TOOL_TIMEOUT_MS,
          session: agentBrowserScopeOfScreen(ctx.scopeKey),
          cairnOrigins: [options.serverUrl],
        });
        return { ok: true, text: result.text };
      } catch (error) {
        return { ok: false, reason: 'tool_failed', message: outcomeMessage(error) };
      }
    }

    const desktopRes = resolveDesktop();
    if (desktopRes.binary === null) {
      return {
        ok: false,
        reason: 'tool_not_ready',
        message: desktopRes.unavailableReason ?? 'cua-driver is not ready on this computer',
      };
    }
    if (ownerControlProbe()) {
      return {
        ok: false,
        reason: 'owner_holds_control',
        message: AGENT_BROWSER_OWNER_CONTROL_REFUSED,
      };
    }
    try {
      const text = await mcpClient.callTool(
        {
          binary: desktopRes.binary,
          platform: desktopRes.platform,
          ...(desktopRes.env !== undefined ? { env: desktopRes.env } : {}),
          ...(desktopRes.embeddedSocket !== undefined
            ? { embeddedSocket: desktopRes.embeddedSocket }
            : {}),
        },
        name,
        args,
        {
          scopeKey: ctx.scopeKey,
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(MACHINE_TOOL_TIMEOUT_MS)]),
        },
      );
      return { ok: true, text };
    } catch (error) {
      return { ok: false, reason: 'tool_failed', message: outcomeMessage(error) };
    }
  };

  return {
    list,
    call,
    hostTools(ctx) {
      return list()
        .filter((tool) => tool.ready)
        .map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema,
          invoke: async (args: Readonly<Record<string, unknown>>) => {
            const outcome = await call(tool.name, { ...args }, ctx);
            if (!outcome.ok) throw new Error(outcome.message);
            return outcome.text;
          },
        }));
    },
    setOwnerControlProbe(probe) {
      ownerControlProbe = probe;
    },
    startProvisioning(startOpts) {
      controller?.start(startOpts);
    },
    retryProvisioning() {
      controller?.retryNow(false);
    },
    async close() {
      if (ownedMcp) await mcpClient.close();
    },
  };
}
