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

export interface LibraryModel {
  readonly id: string;
  readonly sizeBytes: number;
  readonly file: string;
  readonly download: PinnedDownload;
  readonly unpackWith?: readonly { readonly file: string; readonly download: PinnedDownload }[];
}

type ModelState = Pick<MachineSpeechModel, 'state' | 'progress'>;

export interface ModelLibrary<Model extends LibraryModel, Facts> {
  has(modelId: string): boolean;
  models(): (Facts & ModelState)[];
  pick(wanted?: string): Model | null;
  modelPath(model: Model): string;
  engineDir(): string;
  install(modelId: string): Promise<void>;
  remove(modelId: string): void;
}

export type SpeechLibrary = ModelLibrary<SpeechModel, Omit<MachineSpeechModel, keyof ModelState>>;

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

export function createModelLibrary<Model extends LibraryModel, Facts>(options: {
  readonly root: string;
  readonly catalog: readonly Model[];
  readonly factsOf: (model: Model) => Facts;
  readonly engineVersion: string;
  readonly packages: readonly SpeechEnginePackage[] | null;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly onChange?: () => void;
}): ModelLibrary<Model, Facts> {
  const { catalog, packages, engineVersion } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const modelsDir = join(options.root, 'models');
  const engineDir = join(options.root, 'engine', engineVersion);
  const running = new Map<string, { readonly stop: AbortController; progress: number }>();
  const failed = new Set<string>();
  let engineReady: Promise<void> | null = null;

  const modelPath = (model: Model) => join(modelsDir, model.file);
  const isReady = (model: Model) => {
    if (running.has(model.id) || !existsSync(engineDir)) return false;
    try {
      const found = statSync(modelPath(model));
      return model.unpackWith ? found.isDirectory() : found.size === model.sizeBytes;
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
    has: (modelId) => catalog.some((model) => model.id === modelId),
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
              ...options.factsOf(model),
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
      const unpacked = `${modelPath(model)}.unpacked`;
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
        if (model.unpackWith) {
          rmSync(unpacked, { recursive: true, force: true });
          mkdirSync(unpacked);
          await run('tar', ['-xjf', partial, '-C', unpacked, '--strip-components=1']);
          rmSync(partial);
          for (const part of model.unpackWith) {
            const target = join(unpacked, part.file);
            await download(fetchImpl, part.download, target, count, job.stop.signal);
          }
          job.stop.signal.throwIfAborted();
          renameSync(unpacked, modelPath(model));
        } else renameSync(partial, modelPath(model));
      } catch (error) {
        rmSync(partial, { force: true });
        rmSync(unpacked, { recursive: true, force: true });
        if (!job.stop.signal.aborted) {
          failed.add(modelId);
          options.log?.(
            `voice model ${modelId} download failed: ${error instanceof Error ? error.message : String(error)}`,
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
      rmSync(modelPath(model), { recursive: true, force: true });
      changed();
    },
  };
}

export function createSpeechLibrary(options: {
  readonly root: string;
  readonly catalog?: readonly SpeechModel[];
  readonly packages?: readonly SpeechEnginePackage[] | null;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly onChange?: () => void;
}): SpeechLibrary {
  return createModelLibrary({
    ...options,
    catalog: options.catalog ?? SPEECH_MODELS,
    packages: options.packages === undefined ? speechEnginePackages() : options.packages,
    engineVersion: SPEECH_ENGINE_VERSION,
    factsOf: ({ id, label, sizeBytes, languages, vocabulary }) => ({
      id,
      label,
      sizeBytes,
      languages,
      vocabulary,
    }),
  });
}
