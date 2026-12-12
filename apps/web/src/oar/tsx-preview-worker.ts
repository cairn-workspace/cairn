import { compileTsxToPreviewHtml, type TsxCompileResult } from './tsx-preview-compiler.js';

interface CompileRequest {
  id: number;
  source: string;
}

interface CompileResponse {
  id: number;
  result: TsxCompileResult;
}

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<CompileRequest>) => void) | null;
  postMessage: (message: CompileResponse) => void;
};

if (typeof workerScope.postMessage === 'function') {
  workerScope.onmessage = (event: MessageEvent<CompileRequest>) => {
    const { id, source } = event.data;
    const result = compileTsxToPreviewHtml(source);
    workerScope.postMessage({ id, result });
  };
}
