import { compileTsxToPreviewHtml, type TsxCompileResult } from './tsx-preview-compiler.js';

interface CompileRequest {
  id: number;
  source: string;
}

interface CompileResponse {
  id: number;
  result: TsxCompileResult;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<CompileRequest>) => void) | null;
  postMessage: (message: CompileResponse) => void;
}

function isWorkerScope(value: object): value is WorkerScope {
  return 'postMessage' in value && typeof value.postMessage === 'function';
}

if (isWorkerScope(globalThis)) {
  const workerScope = globalThis;
  workerScope.onmessage = (event: MessageEvent<CompileRequest>) => {
    const { id, source } = event.data;
    const result = compileTsxToPreviewHtml(source);
    workerScope.postMessage({ id, result });
  };
}
