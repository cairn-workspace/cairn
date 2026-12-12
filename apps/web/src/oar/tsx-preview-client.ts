import { compileTsxToPreviewHtml, type TsxCompileResult } from './tsx-preview-compiler.js';

const DEFAULT_TIMEOUT_MS = 5_000;
let requestSeq = 0;

/**
 * Compile a TSX deliverable source inside a dedicated parent Web Worker so
 * untrusted syntax/parsing work never blocks the UI thread. Falls back to
 * in-process compilation in non-Worker test environments (e.g. Node/jsdom).
 */
export function compileTsxInParentWorker(
  source: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<TsxCompileResult> {
  if (typeof Worker === 'undefined') {
    return Promise.resolve(compileTsxToPreviewHtml(source));
  }

  return new Promise<TsxCompileResult>((resolve) => {
    const id = ++requestSeq;
    let settled = false;
    let worker: Worker | null = null;
    const finish = (result: TsxCompileResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker?.terminate();
      worker = null;
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: 'TSX preview compilation timed out' });
    }, timeoutMs);

    try {
      worker = new Worker(new URL('./tsx-preview-worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<{ id: number; result: TsxCompileResult }>) => {
        if (event.data?.id !== id) return;
        finish(event.data.result);
      };
      worker.onerror = (event: ErrorEvent) => {
        finish({ ok: false, error: event.message || 'TSX preview worker failed' });
      };
      worker.postMessage({ id, source });
    } catch {
      // If module Worker construction is unavailable in the host environment, run synchronously.
      finish(compileTsxToPreviewHtml(source));
    }
  });
}
