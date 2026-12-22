import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type NshDeltaArtifact,
  type NshpkgArtifact,
  type NshUpdaterChannel,
  type NshUpdaterManifest,
  type NshUpdaterPlatform,
  parseNshUpdaterManifest,
  resolveNshUpdaterFeedUrls,
  selectNshUpdateArtifact,
} from '../../client-host/updater-manifest.js';
import { verifyNshUpdaterArtifact } from './updater-publisher.js';

export type NshUpdaterStatus = 'idle' | 'staged' | 'trial' | 'confirmed' | 'rolled-back';

export interface NshUpdaterState {
  readonly activeVersion: string;
  readonly previousVersion: string | null;
  readonly trialVersion: string | null;
  readonly stagedArtifactPath: string | null;
  readonly status: NshUpdaterStatus;
  readonly bootFailures: number;
  readonly maxBootFailures: number;
  readonly lastCheckedAt: string | null;
  readonly lastError: string | null;
}

export interface NshUpdaterChannelConfig {
  readonly format: 'nshpkg';
  readonly cliScript: 'scripts/release/nsh-updater-manifest.mjs';
  readonly channel: NshUpdaterChannel;
  readonly platform: NshUpdaterPlatform;
  readonly currentVersion: string;
  readonly feedUrls: readonly string[];
}

export type NshUpdateCheckResult =
  | {
      readonly ok: true;
      readonly available: true;
      readonly feedUrl: string;
      readonly manifest: NshUpdaterManifest;
      readonly kind: 'delta' | 'full';
      readonly artifact: NshDeltaArtifact | NshpkgArtifact;
      readonly isDowngrade: boolean;
    }
  | {
      readonly ok: true;
      readonly available: false;
      readonly feedUrl: string;
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly available: false;
      readonly reason: string;
      readonly detail: string;
    };

export type NshStageUpdateResult =
  | {
      readonly ok: true;
      readonly state: NshUpdaterState;
      readonly artifactPath: string;
      readonly sha256: string;
      readonly kind: 'full' | 'delta';
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly detail: string;
    };

export interface NshUpdaterClientOptions {
  readonly stateFile: string;
  readonly updatesDir: string;
  readonly currentVersion: string;
  readonly channel?: NshUpdaterChannel;
  readonly platform?: NshUpdaterPlatform;
  readonly baseUrl?: string;
  readonly envOverride?: string | null;
  readonly publicKeyPem?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface NshUpdaterClient {
  getState(): NshUpdaterState;
  getChannelConfig(): NshUpdaterChannelConfig;
  checkForUpdate(opts?: { readonly allowDowngrade?: boolean }): Promise<NshUpdateCheckResult>;
  stageUpdate(opts: {
    readonly manifest: unknown;
    readonly artifactBytes: Uint8Array;
    readonly publicKeyPem?: string;
    readonly allowDowngrade?: boolean;
  }): NshStageUpdateResult;
  recordBootAttempt(): { readonly rolledBack: boolean; readonly state: NshUpdaterState };
  confirmTrialBoot(): NshUpdaterState;
  rollbackUpdate(reason?: string): NshUpdaterState;
}

const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_MAX_BOOT_FAILURES = 2;

export function resolveNshUpdaterPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): NshUpdaterPlatform {
  if (platform === 'darwin') {
    return arch === 'x64' ? 'darwin-x64' : 'darwin-arm64';
  }
  if (platform === 'win32') {
    return arch === 'arm64' ? 'win32-arm64' : 'win32-x64';
  }
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
}

function writePrivateAtomic(filePath: string, data: Uint8Array | string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data, { mode: PRIVATE_FILE_MODE });
  if (process.platform !== 'win32') {
    chmodSync(tmp, PRIVATE_FILE_MODE);
  }
  renameSync(tmp, filePath);
}

function loadInitialState(stateFile: string, currentVersion: string): NshUpdaterState {
  const fallback: NshUpdaterState = {
    activeVersion: currentVersion,
    previousVersion: null,
    trialVersion: null,
    stagedArtifactPath: null,
    status: 'idle',
    bootFailures: 0,
    maxBootFailures: DEFAULT_MAX_BOOT_FAILURES,
    lastCheckedAt: null,
    lastError: null,
  };
  if (!existsSync(stateFile)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<NshUpdaterState>;
    return {
      activeVersion: typeof raw.activeVersion === 'string' ? raw.activeVersion : currentVersion,
      previousVersion: typeof raw.previousVersion === 'string' ? raw.previousVersion : null,
      trialVersion: typeof raw.trialVersion === 'string' ? raw.trialVersion : null,
      stagedArtifactPath:
        typeof raw.stagedArtifactPath === 'string' ? raw.stagedArtifactPath : null,
      status:
        raw.status === 'staged' ||
        raw.status === 'trial' ||
        raw.status === 'confirmed' ||
        raw.status === 'rolled-back'
          ? raw.status
          : 'idle',
      bootFailures:
        typeof raw.bootFailures === 'number' &&
        Number.isInteger(raw.bootFailures) &&
        raw.bootFailures >= 0
          ? raw.bootFailures
          : 0,
      maxBootFailures:
        typeof raw.maxBootFailures === 'number' &&
        Number.isInteger(raw.maxBootFailures) &&
        raw.maxBootFailures >= 1
          ? raw.maxBootFailures
          : DEFAULT_MAX_BOOT_FAILURES,
      lastCheckedAt: typeof raw.lastCheckedAt === 'string' ? raw.lastCheckedAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    };
  } catch {
    return fallback;
  }
}

export function createNshUpdaterClient(options: NshUpdaterClientOptions): NshUpdaterClient {
  const channel: NshUpdaterChannel = options.channel ?? 'preview';
  const platform: NshUpdaterPlatform = options.platform ?? resolveNshUpdaterPlatform();
  const fetchImpl = options.fetchImpl ?? fetch;
  let state = loadInitialState(options.stateFile, options.currentVersion);

  const persist = (next: NshUpdaterState): NshUpdaterState => {
    state = next;
    writePrivateAtomic(options.stateFile, `${JSON.stringify(state, null, 2)}\n`);
    return state;
  };

  const getChannelConfig = (): NshUpdaterChannelConfig => ({
    format: 'nshpkg',
    cliScript: 'scripts/release/nsh-updater-manifest.mjs',
    channel,
    platform,
    currentVersion: state.activeVersion,
    feedUrls: resolveNshUpdaterFeedUrls({
      channel,
      platform,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.envOverride !== undefined ? { envOverride: options.envOverride } : {}),
    }),
  });

  return {
    getState: () => ({ ...state }),
    getChannelConfig,
    async checkForUpdate(opts) {
      const feedUrls = getChannelConfig().feedUrls;
      const checkedAt = new Date().toISOString();
      let lastDetail = 'no updater feed URLs configured';
      for (const feedUrl of feedUrls) {
        try {
          const response = await fetchImpl(feedUrl, { method: 'GET' });
          if (!response.ok) {
            lastDetail = `feed ${feedUrl} answered HTTP ${response.status}`;
            continue;
          }
          const raw: unknown = await response.json();
          const parsed = parseNshUpdaterManifest(raw);
          if (!parsed.success) {
            lastDetail = parsed.error.issues.map((i) => i.message).join('; ');
            continue;
          }
          const selection = selectNshUpdateArtifact(parsed.data, platform, state.activeVersion, {
            allowDowngrade: opts?.allowDowngrade === true,
          });
          persist({ ...state, lastCheckedAt: checkedAt, lastError: null });
          if (!selection.ok) {
            return {
              ok: true,
              available: false,
              feedUrl,
              reason: selection.reason,
            };
          }
          return {
            ok: true,
            available: true,
            feedUrl,
            manifest: parsed.data,
            kind: selection.kind,
            artifact: selection.artifact,
            isDowngrade: selection.isDowngrade,
          };
        } catch (error) {
          lastDetail = error instanceof Error ? error.message : String(error);
        }
      }
      persist({ ...state, lastCheckedAt: checkedAt, lastError: lastDetail });
      return {
        ok: false,
        available: false,
        reason: 'feed-unavailable',
        detail: lastDetail,
      };
    },
    stageUpdate(opts) {
      const publicKeyPem = (opts.publicKeyPem ?? options.publicKeyPem ?? '').trim();
      if (publicKeyPem.length === 0) {
        return {
          ok: false,
          reason: 'missing-public-key',
          detail: 'Ed25519 updater public key is required to verify staged artifacts',
        };
      }
      const verified = verifyNshUpdaterArtifact({
        manifest: opts.manifest,
        platform,
        artifactBytes: opts.artifactBytes,
        publicKeyPem,
        currentVersion: state.activeVersion,
        allowDowngrade: opts.allowDowngrade,
      });
      if (!verified.ok) {
        return {
          ok: false,
          reason: verified.reason,
          detail: verified.detail,
        };
      }
      const parsed = parseNshUpdaterManifest(opts.manifest);
      if (!parsed.success) {
        return {
          ok: false,
          reason: 'invalid-manifest',
          detail: parsed.error.issues.map((i) => i.message).join('; '),
        };
      }
      const artifactPath = join(options.updatesDir, verified.artifact.filename);
      writePrivateAtomic(artifactPath, opts.artifactBytes);
      const next = persist({
        activeVersion: state.activeVersion,
        previousVersion: state.activeVersion,
        trialVersion: parsed.data.version,
        stagedArtifactPath: artifactPath,
        status: 'staged',
        bootFailures: 0,
        maxBootFailures: parsed.data.trialRollback.maxBootFailures,
        lastCheckedAt: state.lastCheckedAt,
        lastError: null,
      });
      return {
        ok: true,
        state: next,
        artifactPath,
        sha256: verified.sha256,
        kind: verified.kind,
      };
    },
    recordBootAttempt() {
      if ((state.status !== 'staged' && state.status !== 'trial') || state.trialVersion === null) {
        return { rolledBack: false, state: { ...state } };
      }
      const failures = state.bootFailures + 1;
      if (failures >= state.maxBootFailures && state.previousVersion !== null) {
        const rolled = persist({
          ...state,
          activeVersion: state.previousVersion,
          trialVersion: null,
          status: 'rolled-back',
          bootFailures: 0,
          lastError: `trial version ${state.trialVersion} failed ${failures} boot attempt(s); rolled back to ${state.previousVersion}`,
        });
        return { rolledBack: true, state: rolled };
      }
      const next = persist({
        ...state,
        status: 'trial',
        bootFailures: failures,
      });
      return { rolledBack: false, state: next };
    },
    confirmTrialBoot() {
      if (state.trialVersion === null) return { ...state };
      return persist({
        ...state,
        activeVersion: state.trialVersion,
        trialVersion: null,
        status: 'confirmed',
        bootFailures: 0,
        lastError: null,
      });
    },
    rollbackUpdate(reason) {
      if (state.previousVersion === null) return { ...state };
      return persist({
        ...state,
        activeVersion: state.previousVersion,
        trialVersion: null,
        status: 'rolled-back',
        bootFailures: 0,
        lastError: reason ?? 'explicit rollback requested',
      });
    },
  };
}
