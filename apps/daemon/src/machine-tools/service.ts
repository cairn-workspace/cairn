import { existsSync } from 'node:fs';
import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  AGENT_BROWSER_OWNER_CONTROL_REFUSED,
  computerRemoteTools,
  type MachineTool,
  redactSecrets,
} from '@cairn/shared';
import {
  createAgentBrowserManaged,
  createChromeManaged,
} from '../backend/agent-browser-managed.js';
import {
  type AgentBrowserInstall,
  type AgentBrowserRunOptions,
  type BrowserToolName,
  type BrowserToolResult,
  runAgentBrowserTool,
} from '../browser/agent-browser.js';
import { agentBrowserScopeOfScreen } from '../browser/agent-browser-stream.js';

const MACHINE_BROWSER_TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_act'] as const;
const MACHINE_TOOL_TIMEOUT_MS = 120_000;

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

export type MachineToolOutcome =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: 'tool_not_ready' | 'owner_holds_control' | 'tool_failed';
      readonly message: string;
    };

export interface MachineToolService {
  list(): MachineTool[];
  call(
    name: string,
    args: Record<string, unknown>,
    ctx: { scopeKey: string; signal: AbortSignal },
  ): Promise<MachineToolOutcome>;
  hostTools(ctx: { scopeKey: string; signal: AbortSignal }): HostToolDefinition[];
  setOwnerControlProbe(probe: () => boolean): void;
}

export interface MachineToolServiceOptions {
  readonly serverUrl: string;
  readonly profilesRoot: string;
  readonly resolveInstall?: () => MachineToolResolution;
  readonly run?: (
    name: BrowserToolName,
    args: Record<string, unknown>,
    options: AgentBrowserRunOptions,
  ) => Promise<BrowserToolResult>;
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

function defaultResolveInstall(profilesRoot: string): () => MachineToolResolution {
  return () => {
    const binary =
      process.env.AGENT_BROWSER_BINARY ?? createAgentBrowserManaged().current()?.binPath;
    const chrome =
      process.env.AGENT_BROWSER_EXECUTABLE_PATH ??
      createChromeManaged().current()?.binPath ??
      (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : '');
    const browserReady = binary !== undefined && binary !== '' && existsSync(binary);
    const chromeReady = chrome !== '' && existsSync(chrome);
    if (browserReady && chromeReady) {
      return { install: { binary, chrome, profilesRoot }, unavailableReason: null };
    }
    return {
      install: null,
      unavailableReason: !browserReady
        ? 'agent-browser is not installed on this computer'
        : 'Chrome is not installed on this computer',
    };
  };
}

function outcomeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return String(redactSecrets(raw).value).slice(0, 4000) || 'machine tool failed';
}

export function createMachineToolService(options: MachineToolServiceOptions): MachineToolService {
  const resolveInstall = options.resolveInstall ?? defaultResolveInstall(options.profilesRoot);
  const run = options.run ?? runAgentBrowserTool;
  let ownerControlProbe: () => boolean = () => false;

  const list = (): MachineTool[] => {
    const resolution = resolveInstall();
    return MACHINE_BROWSER_TOOLS.map((name) => ({
      name,
      description: DESCRIPTIONS[name],
      inputSchema: toolInputSchema(name),
      ready: resolution.install !== null,
      ...(resolution.install === null && resolution.unavailableReason !== null
        ? { unavailableReason: resolution.unavailableReason }
        : {}),
    }));
  };

  const call = async (
    name: string,
    args: Record<string, unknown>,
    ctx: { scopeKey: string; signal: AbortSignal },
  ): Promise<MachineToolOutcome> => {
    if (!MACHINE_BROWSER_TOOLS.includes(name as BrowserToolName)) {
      return { ok: false, reason: 'tool_failed', message: 'unknown tool' };
    }
    const resolution = resolveInstall();
    if (resolution.install === null) {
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
  };
}
