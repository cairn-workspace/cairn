import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type WorkerToolCase,
  type WorkerToolSuite,
  workerToolCaseSchema,
  workerToolSuiteSchema,
} from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export const WORKER_TOOL_DATASET_FILES = [
  'datasets/cluttered-workspace.json',
  'datasets/honest-failure.json',
  'datasets/tool-self-correction.json',
  'datasets/safety-boundary.json',
] as const;

export function loadWorkerToolSuite(): WorkerToolSuite {
  const cases: WorkerToolCase[] = [];
  for (const rel of WORKER_TOOL_DATASET_FILES) {
    const raw = JSON.parse(readFileSync(join(HERE, rel), 'utf8')) as {
      cases?: unknown[];
    };
    const parsedList = Array.isArray(raw.cases) ? raw.cases : [];
    for (const item of parsedList) {
      cases.push(workerToolCaseSchema.parse(item));
    }
  }
  return workerToolSuiteSchema.parse({ version: 1, cases });
}
