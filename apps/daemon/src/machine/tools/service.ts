import { join } from 'node:path';
import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  AGENT_BROWSER_OWNER_CONTROL_REFUSED,
  computerRemoteTools,
  fenceMachineToolText,
  formatOwnBrowserSetup,
  type MachineTool,
  OWN_BROWSER_TOOL,
  OWN_BROWSER_TOOL_DEF,
  redactSecrets,
} from '@cairn/shared';
import { agentBrowserScopeOfScreen } from '@cairn/shared/agent-browser-session';
import type { AgentBrowserTarget, ChromeTarget } from '../../backend/agent-browser-managed.js';
import {
  type AgentBrowserProvisioner,
  type AgentBrowserProvisionStartOptions,
  type AgentBrowserResolution,
  createAgentBrowserProvisioner,
} from '../../backend/agent-browser-provisioner.js';
import type { ManagedRuntime } from '../../backend/managed-runtime.js';
import {
  type AgentBrowserRunOptions,
  type BrowserToolName,
  type BrowserToolResult,
  runAgentBrowserTool,
} from '../browser/agent-browser.js';
import type { OwnBrowserController } from '../browser/own-browser-mcp.js';
import {
  CuaDriverMcpClient,
  isCuaDriverToolName,
  listCuaDriverMachineTools,
} from '../desktop/cua-driver-mcp.js';
import { probeDesktop, resolveCuaDriverBinary } from '../desktop/desktop-stream.js';
import { resolveLinuxDisplay } from '../desktop/linux-desktop-install.js';

const MACHINE_BROWSER_TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_act'] as const;
const MACHINE_TOOL_TIMEOUT_MS = 120_000;
const OWN_BROWSER_COMMANDS_ARG = 'commands' as const;

const DESCRIPTIONS: Record<BrowserToolName, string> = {
  browser_navigate:
    "Open an http(s) URL in this computer's agent browser. The page stays open in the scoped browser session for later snapshot and action calls.",
  browser_snapshot:
    'Read the current page as an accessibility tree followed by page text. Use it before acting; pass a selector or @ref to read one section in full.',
  browser_act:
    'Perform ordered page actions such as click, fill, type, press, hover, select, scroll, upload and download using fresh refs from browser_snapshot.',
};

export type MachineToolResolution = AgentBrowserResolution;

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

export type MachineToolProvisionStartOptions = AgentBrowserProvisionStartOptions;

export interface MachineToolService {
  list(): MachineTool[];
  call(
    name: string,
    args: Record<string, unknown>,
    ctx: { scopeKey: string; signal: AbortSignal; workspaceDir?: string },
  ): Promise<MachineToolOutcome>;
  hostTools(ctx: {
    scopeKey: string;
    signal: AbortSignal;
    workspaceDir?: string;
  }): HostToolDefinition[];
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
  readonly ownBrowser?: OwnBrowserController;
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
  let controller: AgentBrowserProvisioner | null = null;
  let resolveInstall: () => MachineToolResolution;
  if (options.resolveInstall !== undefined) {
    resolveInstall = options.resolveInstall;
  } else {
    const defaultController = createAgentBrowserProvisioner(options);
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
    const ownBrowserTools: MachineTool[] =
      options.ownBrowser === undefined
        ? []
        : (() => {
            const st = options.ownBrowser.status();
            const ready = st?.state === 'connected';
            const unavailableReason = ready
              ? undefined
              : st?.state === 'pairing'
                ? 'Browser MCP is waiting for Allow in the extension popup'
                : st?.state === 'paused'
                  ? 'Browser MCP is paused in the extension popup'
                  : st?.reason === 'daemon-stopped'
                    ? 'Browser MCP daemon is stopped'
                    : 'Browser MCP extension is not connected';
            return [
              {
                name: OWN_BROWSER_TOOL,
                description: OWN_BROWSER_TOOL_DEF.description,
                inputSchema: structuredClone(OWN_BROWSER_TOOL_DEF.parameters) as Record<
                  string,
                  unknown
                >,
                ready,
                ...(unavailableReason !== undefined ? { unavailableReason } : {}),
              },
            ];
          })();
    return [...browserTools, ...cuaTools, ...ownBrowserTools];
  };

  let reportChange: MachineToolProvisionStartOptions['onChange'];

  const call = async (
    name: string,
    args: Record<string, unknown>,
    ctx: { scopeKey: string; signal: AbortSignal; workspaceDir?: string },
  ): Promise<MachineToolOutcome> => {
    const isBrowser = MACHINE_BROWSER_TOOLS.includes(name as BrowserToolName);
    const isOwnBrowser = name === OWN_BROWSER_TOOL && options.ownBrowser !== undefined;
    const isCua = !isBrowser && !isOwnBrowser && isCuaDriverToolName(name);
    if (!isBrowser && !isOwnBrowser && !isCua) {
      return { ok: false, reason: 'tool_failed', message: 'unknown tool' };
    }
    if (isOwnBrowser && options.ownBrowser !== undefined) {
      const rawCommands = args[OWN_BROWSER_COMMANDS_ARG];
      const commands = typeof rawCommands === 'string' ? rawCommands : '';
      try {
        const outcome = await options.ownBrowser.runCommands(commands, {
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(MACHINE_TOOL_TIMEOUT_MS)]),
          ...(ctx.workspaceDir !== undefined ? { workspaceDir: ctx.workspaceDir } : {}),
        });
        if (outcome.kind === 'done') {
          return { ok: true, text: fenceMachineToolText(name, outcome.text) };
        }
        if (outcome.kind === 'setup') {
          return { ok: true, text: formatOwnBrowserSetup(outcome.setup) };
        }
        return { ok: false, reason: 'tool_failed', message: outcomeMessage(outcome.text) };
      } catch (error) {
        return { ok: false, reason: 'tool_failed', message: outcomeMessage(error) };
      }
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
          ...(ctx.workspaceDir !== undefined ? { workspaceDir: ctx.workspaceDir } : {}),
        });
        if (name === 'browser_navigate') reportChange?.();
        return { ok: true, text: fenceMachineToolText(name, result.text) };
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
          ...(options.cairnHome !== undefined
            ? { recordingsRoot: join(options.cairnHome, 'recordings') }
            : {}),
        },
      );
      return { ok: true, text: fenceMachineToolText(name, text) };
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
          alwaysLoad: true,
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
      reportChange = startOpts?.onChange;
      controller?.start(startOpts);
    },
    retryProvisioning() {
      controller?.retryNow(false);
    },
    async close() {
      controller?.stop();
      if (ownedMcp) await mcpClient.close();
    },
  };
}
