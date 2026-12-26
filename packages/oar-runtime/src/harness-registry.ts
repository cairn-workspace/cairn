import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CredentialStore } from '@botiverse/oar';
import { OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime } from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { readCodebuddyAccountUsage } from './codebuddy-usage.js';
import {
  antigravityRuntime,
  bottegaRuntime,
  bubRuntime,
  claudeRuntime,
  codebuddyRuntime,
  codexRuntime,
  createPiRuntime,
  cursorRuntime,
  cybionRuntime,
  devinRuntime,
  dimRuntime,
  dshRuntime,
  factoryRuntime,
  fxRuntime,
  grokRuntime,
  kimiRuntime,
  minimaxCodeRuntime,
  morphRuntime,
  museRuntime,
  oiRuntime,
  opencodeRuntime,
  type PiRuntimeOptions,
  qoderRuntime,
  qwenRuntime,
  type Runtime,
  vibeRuntime,
} from './runtimes.js';

type StaticHarnessRuntime = Exclude<OarManagedHarnessRuntime, 'pi'>;

export const OAR_CREDENTIAL_STORE_PATCHES: Readonly<
  Partial<Record<StaticHarnessRuntime, readonly CredentialStore[]>>
> = Object.freeze({
  antigravity: Object.freeze([
    Object.freeze({ kind: 'keychain' as const }),
    Object.freeze({
      kind: 'file' as const,
      directoryEnv: 'GEMINI_HOME',
      defaultDirectory: '.gemini',
      path: 'antigravity-cli/antigravity-oauth-token',
    }),
  ]),
});

function withCredentialStorePatch(id: StaticHarnessRuntime, runtime: Runtime): Runtime {
  const stores = OAR_CREDENTIAL_STORE_PATCHES[id];
  if (stores === undefined) return runtime;
  return {
    ...runtime,
    credentials: {
      ...runtime.credentials,
      stores,
    },
  };
}

const antigravityPerAccountRuntime: Runtime = withCredentialStorePatch(
  'antigravity',
  antigravityRuntime,
);

const codebuddyWithUsageRuntime: Runtime = {
  ...codebuddyRuntime,
  accountUsage: readCodebuddyAccountUsage,
};

const STATIC_HARNESS_RUNTIMES: Readonly<Record<StaticHarnessRuntime, Runtime>> = Object.freeze({
  antigravity: antigravityPerAccountRuntime,
  bottega: bottegaRuntime,
  bub: bubRuntime,
  claude: claudeRuntime,
  codebuddy: codebuddyWithUsageRuntime,
  codex: codexRuntime,
  cursor: cursorRuntime,
  cybion: cybionRuntime,
  devin: devinRuntime,
  dim: dimRuntime,
  dsh: dshRuntime,
  factory: factoryRuntime,
  fx: fxRuntime,
  grok: grokRuntime,
  kimi: kimiRuntime,
  'minimax-code': minimaxCodeRuntime,
  morph: morphRuntime,
  muse: museRuntime,
  oi: oiRuntime,
  opencode: opencodeRuntime,
  qoder: qoderRuntime,
  qwen: qwenRuntime,
  vibe: vibeRuntime,
});

export const OAR_HARNESS_RUNTIME_IDS: readonly OarManagedHarnessRuntime[] = Object.freeze(
  OAR_MANAGED_HARNESSES.map((descriptor) => descriptor.id as OarManagedHarnessRuntime),
);

const HARNESS_ID_SET: ReadonlySet<string> = new Set(OAR_HARNESS_RUNTIME_IDS);

export function isOarHarnessRuntimeId(value: string): value is OarManagedHarnessRuntime {
  return HARNESS_ID_SET.has(value);
}

export function resolveDefaultPiRuntime(
  entryDir = dirname(fileURLToPath(import.meta.url)),
  options: Omit<PiRuntimeOptions, 'execution' | 'command' | 'args'> = {},
): Runtime {
  const siblingPiRpcEntry = join(entryDir, 'pi-rpc-entry.mjs');
  return existsSync(siblingPiRpcEntry)
    ? createPiRuntime({
        ...options,
        execution: 'subprocess',
        command: nodeExecPath(),
        args: [siblingPiRpcEntry],
      } as PiRuntimeOptions)
    : createPiRuntime({ ...options, execution: 'subprocess' } as PiRuntimeOptions);
}

export interface OarHarnessRuntimeOverrides<R = Runtime> {
  readonly piRuntime?: R;
  readonly runtimes?: Readonly<Partial<Record<OarManagedHarnessRuntime, R>>>;
}

export function resolveOarHarnessRuntime(
  runtime: OarManagedHarnessRuntime,
  opts?: OarHarnessRuntimeOverrides,
): Runtime {
  const override = opts?.runtimes?.[runtime];
  if (override !== undefined) return override;
  if (runtime === 'pi') return opts?.piRuntime ?? resolveDefaultPiRuntime();
  return STATIC_HARNESS_RUNTIMES[runtime];
}

export interface OarHarnessRegistry {
  get(runtime: OarManagedHarnessRuntime): Runtime;
  has(runtime: string): runtime is OarManagedHarnessRuntime;
  list(): readonly OarManagedHarnessRuntime[];
}

export function createOarHarnessRegistry(
  options: {
    readonly piRuntime?: Runtime;
    readonly overrides?: Readonly<Partial<Record<OarManagedHarnessRuntime, Runtime>>>;
  } = {},
): OarHarnessRegistry {
  const resolved = new Map<OarManagedHarnessRuntime, Runtime>();
  const overrides = {
    ...(options.piRuntime !== undefined ? { piRuntime: options.piRuntime } : {}),
    ...(options.overrides !== undefined ? { runtimes: options.overrides } : {}),
  };
  return {
    get(runtime) {
      const cached = resolved.get(runtime);
      if (cached !== undefined) return cached;
      const next = resolveOarHarnessRuntime(runtime, overrides);
      resolved.set(runtime, next);
      return next;
    },
    has(runtime): runtime is OarManagedHarnessRuntime {
      return isOarHarnessRuntimeId(runtime);
    },
    list() {
      return OAR_HARNESS_RUNTIME_IDS;
    },
  };
}
