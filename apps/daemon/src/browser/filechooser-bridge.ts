import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BrowserFileChooserFile,
  MAX_BROWSER_FILECHOOSER_FILE_BYTES,
  MAX_BROWSER_FILECHOOSER_FILES,
  MAX_BROWSER_FILECHOOSER_TOTAL_BYTES,
} from '@cairn/shared';

export interface PlaywrightFileChooserElementLike {
  getAttribute?(name: string): Promise<string | null> | string | null;
}

export interface PlaywrightFileChooserLike {
  isMultiple(): boolean;
  setFiles(files: string | readonly string[]): Promise<void> | void;
  element?(): PlaywrightFileChooserElementLike | null | undefined;
}

export interface PlaywrightPageFileChooserSource {
  on(event: 'filechooser', listener: (chooser: PlaywrightFileChooserLike) => void): unknown;
  off?(event: 'filechooser', listener: (chooser: PlaywrightFileChooserLike) => void): unknown;
}

export interface BrowserFileChooserEvent {
  type: 'filechooser';
  requestId: string;
  multiple: boolean;
  accept?: string;
  selector?: string;
  backendNodeId?: number;
}

export interface BrowserFileChooserResultEvent {
  type: 'filechooser_result';
  requestId: string;
  ok: boolean;
  canceled?: boolean;
  fileCount?: number;
  error?: string;
}

export interface BrowserFileChooserFulfillInput {
  scopeKey: string;
  requestId: string;
  canceled?: boolean;
  files?: readonly BrowserFileChooserFile[];
}

export interface BrowserFileChooserHandler {
  setFiles: (paths: string[]) => Promise<void> | void;
  cancel?: () => Promise<void> | void;
  emit?: (event: BrowserFileChooserResultEvent) => void;
}

export interface BrowserFileChooserBridgeOptions {
  tempRoot?: string;
  ttlMs?: number;
  cleanupDelayMs?: number;
  maxPending?: number;
}

interface PendingEntry {
  requestId: string;
  scopeKey: string;
  multiple: boolean;
  handler: BrowserFileChooserHandler;
  timer: NodeJS.Timeout;
}

interface StagedDirEntry {
  dir: string;
  scopeKey: string;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_CLEANUP_DELAY_MS = 60_000;
const DEFAULT_MAX_PENDING = 32;
const MAX_FILENAME_LENGTH = 180;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function sanitizeFileChooserFilename(rawName: string, index: number): string {
  const parts = rawName.split(/[/\\]/);
  const rawLeaf = parts[parts.length - 1] ?? '';
  let cleaned = '';
  for (let i = 0; i < rawLeaf.length; i += 1) {
    const code = rawLeaf.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += rawLeaf[i];
    }
  }
  const trimmed = cleaned.trim().slice(0, MAX_FILENAME_LENGTH);
  if (trimmed === '' || trimmed === '.' || trimmed === '..') {
    return `upload-${index + 1}`;
  }
  return trimmed;
}

function decodeBase64File(contentBase64: string): Buffer | null {
  const normalized = contentBase64.replace(/[\r\n\t ]+/g, '');
  if (normalized.length % 4 !== 0 || !BASE64_PATTERN.test(normalized)) {
    return null;
  }
  const buf = Buffer.from(normalized, 'base64');
  if (buf.byteLength > MAX_BROWSER_FILECHOOSER_FILE_BYTES) {
    return null;
  }
  return buf;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function optionalPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

export class BrowserFileChooserBridge {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly stagedDirs = new Map<string, StagedDirEntry>();
  private readonly tempRoot: string;
  private readonly ttlMs: number;
  private readonly cleanupDelayMs: number;
  private readonly maxPending: number;

  constructor(options: BrowserFileChooserBridgeOptions = {}) {
    this.tempRoot = options.tempRoot ?? tmpdir();
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.cleanupDelayMs = options.cleanupDelayMs ?? DEFAULT_CLEANUP_DELAY_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  }

  hasPending(scopeKey: string, requestId: string): boolean {
    const entry = this.pending.get(requestId);
    return entry !== undefined && entry.scopeKey === scopeKey;
  }

  attachPage(
    scopeKey: string,
    page: PlaywrightPageFileChooserSource,
    emit: (event: BrowserFileChooserEvent | BrowserFileChooserResultEvent) => void,
  ): () => void {
    const activeIds = new Set<string>();
    const onChooser = (chooser: PlaywrightFileChooserLike) => {
      void (async () => {
        const multiple = Boolean(chooser.isMultiple());
        let accept: string | undefined;
        try {
          const rawAccept = await chooser.element?.()?.getAttribute?.('accept');
          accept = optionalNonEmptyString(rawAccept);
        } catch (err) {
          console.warn('[filechooser-bridge] failed to read input accept attribute', {
            scopeKey,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        const event = this.registerEntry(
          scopeKey,
          {
            requestId: randomUUID(),
            multiple,
            ...(accept === undefined ? {} : { accept }),
          },
          {
            setFiles: async (paths) => {
              await chooser.setFiles(paths);
            },
            emit: (result) => {
              activeIds.delete(result.requestId);
              emit(result);
            },
          },
        );
        activeIds.add(event.requestId);
        emit(event);
      })();
    };
    page.on('filechooser', onChooser);
    return () => {
      page.off?.('filechooser', onChooser);
      for (const id of activeIds) {
        this.dropPending(id);
      }
      activeIds.clear();
    };
  }

  registerStreamEvent(
    scopeKey: string,
    raw: Record<string, unknown>,
    handler: BrowserFileChooserHandler,
  ): BrowserFileChooserEvent {
    const requestId = optionalNonEmptyString(raw.requestId) ?? randomUUID();
    const multiple = raw.multiple === true;
    const accept = optionalNonEmptyString(raw.accept);
    const selector = optionalNonEmptyString(raw.selector);
    const backendNodeId = optionalPositiveInt(raw.backendNodeId);
    return this.registerEntry(
      scopeKey,
      {
        requestId,
        multiple,
        ...(accept === undefined ? {} : { accept }),
        ...(selector === undefined ? {} : { selector }),
        ...(backendNodeId === undefined ? {} : { backendNodeId }),
      },
      handler,
    );
  }

  async respond(input: BrowserFileChooserFulfillInput): Promise<BrowserFileChooserResultEvent> {
    const entry = this.pending.get(input.requestId);
    if (entry === undefined || entry.scopeKey !== input.scopeKey) {
      return {
        type: 'filechooser_result',
        requestId: input.requestId,
        ok: false,
        error: 'filechooser request not found or expired',
      };
    }

    if (input.canceled === true) {
      this.dropPending(input.requestId);
      try {
        await entry.handler.cancel?.();
      } catch (err) {
        console.warn('[filechooser-bridge] cancel handler failed', {
          scopeKey: input.scopeKey,
          requestId: input.requestId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      const result: BrowserFileChooserResultEvent = {
        type: 'filechooser_result',
        requestId: input.requestId,
        ok: true,
        canceled: true,
        fileCount: 0,
      };
      entry.handler.emit?.(result);
      return result;
    }

    const files = input.files ?? [];
    if (files.length === 0) {
      return this.failAndEmit(entry, 'at least one file is required', false);
    }
    if (files.length > MAX_BROWSER_FILECHOOSER_FILES) {
      return this.failAndEmit(
        entry,
        `at most ${MAX_BROWSER_FILECHOOSER_FILES} files may be uploaded`,
        false,
      );
    }
    if (!entry.multiple && files.length > 1) {
      return this.failAndEmit(entry, 'filechooser only accepts a single file', false);
    }

    const decoded: Array<{ name: string; bytes: Buffer }> = [];
    let totalBytes = 0;
    const usedNames = new Set<string>();
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (file === undefined) continue;
      const bytes = decodeBase64File(file.contentBase64);
      if (bytes === null) {
        return this.failAndEmit(entry, `invalid or oversized file payload at index ${i}`, false);
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_BROWSER_FILECHOOSER_TOTAL_BYTES) {
        return this.failAndEmit(entry, 'total file upload size exceeds limit', false);
      }
      let safeName = sanitizeFileChooserFilename(file.name, i);
      if (usedNames.has(safeName)) {
        safeName = `${i + 1}-${safeName}`.slice(0, MAX_FILENAME_LENGTH);
      }
      usedNames.add(safeName);
      decoded.push({ name: safeName, bytes });
    }

    this.dropPending(input.requestId);
    const stageDir = await mkdtemp(join(this.tempRoot, 'cairn-fc-'));
    await chmod(stageDir, 0o700).catch(() => {});
    const stagedPaths: string[] = [];
    try {
      for (const item of decoded) {
        const target = join(stageDir, item.name);
        await writeFile(target, item.bytes, { mode: 0o600 });
        stagedPaths.push(target);
      }
      await entry.handler.setFiles(stagedPaths);
    } catch (error) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      return this.failAndEmit(entry, `setFiles failed: ${message}`, true);
    }

    this.trackStagedDir(stageDir, entry.scopeKey);
    const result: BrowserFileChooserResultEvent = {
      type: 'filechooser_result',
      requestId: input.requestId,
      ok: true,
      fileCount: stagedPaths.length,
    };
    entry.handler.emit?.(result);
    return result;
  }

  async clearScope(scopeKey: string): Promise<void> {
    for (const [id, entry] of this.pending) {
      if (entry.scopeKey === scopeKey) {
        this.dropPending(id);
        try {
          await entry.handler.cancel?.();
        } catch (err) {
          console.warn('[filechooser-bridge] cancel handler failed during clearScope', {
            scopeKey,
            requestId: id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    const dirs: string[] = [];
    for (const [dir, info] of this.stagedDirs) {
      if (info.scopeKey === scopeKey) {
        if (info.timer !== null) clearTimeout(info.timer);
        this.stagedDirs.delete(dir);
        dirs.push(dir);
      }
    }
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
  }

  async dispose(): Promise<void> {
    for (const id of [...this.pending.keys()]) {
      this.dropPending(id);
    }
    const dirs = [...this.stagedDirs.keys()];
    for (const info of this.stagedDirs.values()) {
      if (info.timer !== null) clearTimeout(info.timer);
    }
    this.stagedDirs.clear();
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
  }

  private registerEntry(
    scopeKey: string,
    eventData: Omit<BrowserFileChooserEvent, 'type'>,
    handler: BrowserFileChooserHandler,
  ): BrowserFileChooserEvent {
    if (this.pending.size >= this.maxPending) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.dropPending(oldest);
    }
    this.dropPending(eventData.requestId);
    const timer = setTimeout(() => {
      const expired = this.pending.get(eventData.requestId);
      if (expired === undefined) return;
      this.pending.delete(eventData.requestId);
      try {
        void Promise.resolve(expired.handler.cancel?.()).catch((err: unknown) => {
          console.warn('[filechooser-bridge] async cancel handler failed on TTL expiry', {
            scopeKey,
            requestId: eventData.requestId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      } catch (err) {
        console.warn('[filechooser-bridge] cancel handler failed on TTL expiry', {
          scopeKey,
          requestId: eventData.requestId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }, this.ttlMs);
    timer.unref();
    this.pending.set(eventData.requestId, {
      requestId: eventData.requestId,
      scopeKey,
      multiple: eventData.multiple,
      handler,
      timer,
    });
    return { type: 'filechooser', ...eventData };
  }

  private dropPending(requestId: string): void {
    const existing = this.pending.get(requestId);
    if (existing === undefined) return;
    clearTimeout(existing.timer);
    this.pending.delete(requestId);
  }

  private failAndEmit(
    entry: PendingEntry,
    error: string,
    emitResult: boolean,
  ): BrowserFileChooserResultEvent {
    const result: BrowserFileChooserResultEvent = {
      type: 'filechooser_result',
      requestId: entry.requestId,
      ok: false,
      error,
    };
    if (emitResult) {
      entry.handler.emit?.(result);
    }
    return result;
  }

  private trackStagedDir(dir: string, scopeKey: string): void {
    const timer = setTimeout(() => {
      this.stagedDirs.delete(dir);
      void rm(dir, { recursive: true, force: true }).catch(() => {});
    }, this.cleanupDelayMs);
    timer.unref();
    this.stagedDirs.set(dir, { dir, scopeKey, timer });
  }
}

export const defaultBrowserFileChooserBridge = new BrowserFileChooserBridge();
