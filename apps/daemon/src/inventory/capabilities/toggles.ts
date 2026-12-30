import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_RUNNER_CAPABILITY_TOGGLES,
  type RunnerCapabilitySnapshot,
  type RunnerCapabilityToggles,
  type RunnerCapabilityTogglesPatch,
  type RunnerOptionalCapabilityKey,
  runnerCapabilityTogglesPatchSchema,
  runnerCapabilityTogglesSchema,
} from '@cairn/shared/client-host/runner-capabilities';
import { writePrivateFile } from '../../machine/private-fs.js';

const CAPABILITIES_FILE = 'capabilities.json';

interface StoredCapabilities {
  readonly toggles: RunnerCapabilityToggles;
  readonly updatedAt: number | null;
}

function readStoredCapabilities(home: string): StoredCapabilities {
  const filePath = join(home, CAPABILITIES_FILE);
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
      toggles?: unknown;
      updatedAt?: unknown;
    };
    const parsed = runnerCapabilityTogglesSchema.safeParse(raw.toggles ?? raw);
    if (!parsed.success) {
      return { toggles: { ...DEFAULT_RUNNER_CAPABILITY_TOGGLES }, updatedAt: null };
    }
    const updatedAt =
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null;
    return { toggles: parsed.data, updatedAt };
  } catch {
    return { toggles: { ...DEFAULT_RUNNER_CAPABILITY_TOGGLES }, updatedAt: null };
  }
}

export function readRunnerCapabilityToggles(home: string): RunnerCapabilityToggles {
  return readStoredCapabilities(home).toggles;
}

export interface RunnerCapabilityRegistry {
  getToggles(): RunnerCapabilityToggles;
  setToggles(patch: unknown): RunnerCapabilitySnapshot;
  isEnabled(key: RunnerOptionalCapabilityKey): boolean;
  loadIfEnabled<T>(key: RunnerOptionalCapabilityKey, loader: () => Promise<T>): Promise<T | null>;
  snapshot(): RunnerCapabilitySnapshot;
}

export function createRunnerCapabilityRegistry(options: {
  readonly home: string;
  readonly onChange?: (snapshot: RunnerCapabilitySnapshot) => void;
}): RunnerCapabilityRegistry {
  const loaded = new Set<RunnerOptionalCapabilityKey>();
  let state = readStoredCapabilities(options.home);

  const snapshot = (): RunnerCapabilitySnapshot => ({
    toggles: { ...state.toggles },
    loaded: [...loaded],
    updatedAt: state.updatedAt,
  });

  return {
    getToggles: () => ({ ...state.toggles }),
    setToggles: (rawPatch: unknown) => {
      const parsed = runnerCapabilityTogglesPatchSchema.parse(
        rawPatch,
      ) as RunnerCapabilityTogglesPatch;
      const next: RunnerCapabilityToggles = {
        cua: parsed.cua ?? state.toggles.cua,
        voice: parsed.voice ?? state.toggles.voice,
        webFetch: parsed.webFetch ?? state.toggles.webFetch,
      };
      state = { toggles: next, updatedAt: Date.now() };
      writePrivateFile(
        join(options.home, CAPABILITIES_FILE),
        `${JSON.stringify({ toggles: state.toggles, updatedAt: state.updatedAt }, null, 2)}\n`,
      );
      const snap = snapshot();
      options.onChange?.(snap);
      return snap;
    },
    isEnabled: (key) => state.toggles[key],
    loadIfEnabled: async (key, loader) => {
      if (!state.toggles[key]) return null;
      const value = await loader();
      loaded.add(key);
      return value;
    },
    snapshot,
  };
}
