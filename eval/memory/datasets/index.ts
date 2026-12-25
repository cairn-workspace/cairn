import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type MemoryDimension,
  type MemoryEvalCase,
  type MemoryEvalSuite,
  type MemorySplit,
  memoryEvalSuiteSchema,
} from '../schema.js';
import { ABSTENTION_EXPANSION_CASES } from './abstention.js';
import { COMPACTION_RETENTION_CASES } from './compaction-retention.js';
import { EXTRACTION_EXPANSION_CASES } from './extraction.js';
import { KNOWLEDGE_UPDATE_EXPANSION_CASES } from './knowledge-update.js';
import { MULTI_HOP_EXPANSION_CASES } from './multi-hop-reasoning.js';
import { TEMPORAL_EXPANSION_CASES } from './temporal-reasoning.js';
import { WRITE_CURATION_CASES } from './write-curation.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE_CASES_PATH = join(HERE, '..', 'cases.json');

export function loadMemoryV2Suite(): MemoryEvalSuite {
  const baseSuite = memoryEvalSuiteSchema.parse(JSON.parse(readFileSync(BASE_CASES_PATH, 'utf8')));
  return memoryEvalSuiteSchema.parse({
    version: Math.max(2, baseSuite.version),
    cases: [
      ...baseSuite.cases,
      ...EXTRACTION_EXPANSION_CASES,
      ...MULTI_HOP_EXPANSION_CASES,
      ...TEMPORAL_EXPANSION_CASES,
      ...KNOWLEDGE_UPDATE_EXPANSION_CASES,
      ...ABSTENTION_EXPANSION_CASES,
      ...WRITE_CURATION_CASES,
      ...COMPACTION_RETENTION_CASES,
    ],
  });
}

export function loadMemoryCases(options?: {
  split?: MemorySplit | 'all';
  dimension?: MemoryDimension | null;
}): MemoryEvalCase[] {
  const split = options?.split ?? 'all';
  const dimension = options?.dimension ?? null;
  return loadMemoryV2Suite().cases.filter((testCase) => {
    if (split !== 'all' && testCase.split !== split) return false;
    if (dimension !== null && testCase.dimension !== dimension) return false;
    return true;
  });
}
