import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { MachineSpeechModel } from '@cairn/shared';
import {
  type PinnedDownload,
  SPEECH_ENGINE_VERSION,
  SPEECH_MODELS,
  type SpeechEnginePackage,
  type SpeechModel,
  speechEnginePackages,
} from './speech-models.js';

const run = promisify(execFile);
const PROGRESS_STEP = 0.02;

export interface SpeechLibrary {
  models(): MachineSpeechModel[];
  pick(wanted?: string): SpeechModel | null;
  modelPath(model: SpeechModel): string;
  engineDir(): string;
  install(modelId: string): Promise<void>;
  remove(modelId: string): void;
}

async function download(
  fetchImpl: typeof fetch,
  source: PinnedDownload,
  target: string,
  onBytes: (bytes: number) => void = () => {},
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchImpl(source.url, signal ? { signal } : {});
  if (!response.ok || response.body === null) {
    throw new Error(`download failed: HTTP ${response.status}`);
  }
  const hash = createHash(source.hash.algorithm);
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      onBytes(chunk.byteLength);
      done(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body),
    meter,
    createWriteStream(target, { mode: 0o600 }),
    {
      ...(signal ? { signal } : {}),
    },
  );
  const encoding = source.hash.algorithm === 'sha512' ? 'base64' : 'hex';
  if (hash.digest(encoding) !== source.hash.digest) throw new Error('download checksum mismatch');
}

export function createSpeechLibrary(options: {
  readonly root: string;
  readonly catalog?: readonly SpeechModel[];
  readonly packages?: readonly SpeechEnginePackage[] | null;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly onChange?: () => void;
}): SpeechLibrary {
  const catalog = options.catalog ?? SPEECH_MODELS;
  const packages = options.packages === undefined ? speechEnginePackages() : options.packages;
  const fetchImpl = options.fetchImpl ?? fetch;
  const modelsDir = join(options.root, 'models');
  const engineDir = join(options.root, 'engine', SPEECH_ENGINE_VERSION);
  const running = new Map<string, { readonly stop: AbortController; progress: number }>();
  const failed = new Set<string>();
  let engineReady: Promise<void> | null = null;

  const modelPath = (model: SpeechModel) => join(modelsDir, model.file);
  const isReady = (model: SpeechModel) => {
    if (running.has(model.id) || !existsSync(engineDir)) return false;
    try {
      return statSync(modelPath(model)).size === model.sizeBytes;
    } catch {
      return false;
    }
  };
  const changed = () => options.onChange?.();

  const installEngine = async () => {
    if (existsSync(engineDir)) return;
    if (packages === null) throw new Error('no speech engine for this platform');
    const staging = `${engineDir}.partial`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    for (const item of packages) {
      const target = join(staging, 'node_modules', item.name);
      mkdirSync(target, { recursive: true });
      const archive = join(staging, 'package.tgz');
      await download(fetchImpl, item.download, archive);
      await run('tar', ['-xzf', archive, '-C', target, '--strip-components=1']);
      rmSync(archive);
    }
    renameSync(staging, engineDir);
  };

  const ensureEngine = () => {
    engineReady ??= installEngine().finally(() => {
      engineReady = null;
    });
    return engineReady;
  };

  return {
    models: () =>
      packages === null
        ? []
        : catalog.map((model) => {
            const active = running.get(model.id);
            const state = active
              ? 'downloading'
              : isReady(model)
                ? 'ready'
                : failed.has(model.id)
                  ? 'failed'
                  : 'absent';
            return {
              id: model.id,
              label: model.label,
              sizeBytes: model.sizeBytes,
              languages: model.languages,
              vocabulary: model.vocabulary,
              state,
              ...(active ? { progress: active.progress } : {}),
            };
          }),
    pick: (wanted) =>
      catalog.find((model) => (wanted === undefined || model.id === wanted) && isReady(model)) ??
      null,
    modelPath,
    engineDir: () => engineDir,
    async install(modelId) {
      const model = catalog.find((entry) => entry.id === modelId);
      if (model === undefined || running.has(modelId) || isReady(model)) return;
      const job = { stop: new AbortController(), progress: 0 };
      running.set(modelId, job);
      failed.delete(modelId);
      changed();
      const partial = `${modelPath(model)}.partial`;
      try {
        mkdirSync(modelsDir, { recursive: true, mode: 0o700 });
        await ensureEngine();
        job.stop.signal.throwIfAborted();
        let received = 0;
        const count = (bytes: number) => {
          received += bytes;
          const progress = Math.min(1, received / model.sizeBytes);
          if (progress - job.progress < PROGRESS_STEP) return;
          job.progress = progress;
          changed();
        };
        await download(fetchImpl, model.download, partial, count, job.stop.signal);
        renameSync(partial, modelPath(model));
      } catch (error) {
        rmSync(partial, { force: true });
        if (!job.stop.signal.aborted) {
          failed.add(modelId);
          options.log?.(
            `speech model ${modelId} download failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        running.delete(modelId);
        changed();
      }
    },
    remove(modelId) {
      const model = catalog.find((entry) => entry.id === modelId);
      if (model === undefined) return;
      running.get(modelId)?.stop.abort();
      failed.delete(modelId);
      rmSync(modelPath(model), { force: true });
      changed();
    },
  };
}
