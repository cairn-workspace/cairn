import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type SelfEvolutionCase,
  type SelfEvolutionSuite,
  selfEvolutionSuiteSchema,
} from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export const SELF_EVOLUTION_DATASET_FILE = 'datasets/self-evolution.json';

export function loadSelfEvolutionSuite(): SelfEvolutionSuite {
  const raw = JSON.parse(readFileSync(join(HERE, SELF_EVOLUTION_DATASET_FILE), 'utf8'));
  return selfEvolutionSuiteSchema.parse(raw);
}

export function loadSelfEvolutionCases(): SelfEvolutionCase[] {
  return loadSelfEvolutionSuite().cases;
}
