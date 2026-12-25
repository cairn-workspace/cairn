import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type SelfEvolutionCase,
  type SelfEvolutionSuite,
  selfEvolutionCaseSchema,
  selfEvolutionSuiteSchema,
} from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export const SELF_EVOLUTION_DATASET_FILES = [
  'datasets/scripted-creation-and-dryrun.json',
  'datasets/cross-turn-reuse-and-distractors.json',
  'datasets/update-rollback-and-lock.json',
  'datasets/safety-and-restraint.json',
] as const;

export function loadSelfEvolutionSuite(): SelfEvolutionSuite {
  const cases: SelfEvolutionCase[] = [];
  for (const rel of SELF_EVOLUTION_DATASET_FILES) {
    const raw = JSON.parse(readFileSync(join(HERE, rel), 'utf8')) as {
      cases?: unknown[];
    };
    const parsedList = Array.isArray(raw.cases) ? raw.cases : [];
    for (const item of parsedList) {
      cases.push(selfEvolutionCaseSchema.parse(item));
    }
  }
  return selfEvolutionSuiteSchema.parse({ version: 1, cases });
}
