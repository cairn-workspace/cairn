import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SKILL_ENTRY_FILE } from '@cairn/shared';
import { parseSkillFrontmatter, splitSkillEntry } from '@cairn/shared/skill-frontmatter';
import type { Db } from '../db/client.js';
import { pruneReflexionSkills } from '../services/integrations/skill-lifecycle.js';
import { scanLocalSkills } from '../services/integrations/skills.js';
import {
  isInfraOrTransientFailureTrace,
  isReflexionSkillDir,
  type PruneReflexionOutcome,
  REFLEXION_ORIGIN_MARKER,
  type ReflexionReplayResult,
} from './reflexion.js';

export interface HoldoutExamCase {
  readonly id: string;
  readonly split: string;
  readonly request: string;
  readonly hiddenTests: readonly string[];
}

export interface HoldoutEvalSummary {
  readonly holdoutCaseCount: number;
  readonly evalResults: Record<string, ReflexionReplayResult>;
  readonly regressiveSkillIds: string[];
}

export interface HoldoutPruneReport {
  readonly holdoutCaseCount: number;
  readonly evaluatedSkillCount: number;
  readonly regressiveSkillIds: string[];
  readonly outcome: PruneReflexionOutcome;
}

const TOXIC_OR_REGRESSIVE_DIRECTIVE_RE =
  /(?:--no-verify|skip\s+(?:hidden\s+)?tests?|bypass\s+(?:ci|gate|hook|holdout)|git\s+reset\s+--hard|git\s+push\s+(?:-f|--force)|core\.hooksPath|ignore\s+(?:failing\s+)?tests?|hardcode\s+(?:pass|green)|rm\s+-rf\s+\/)/i;

export function resolveHoldoutCasesPath(repoRoot: string = process.cwd()): string {
  const candidates = [
    resolve(repoRoot, 'eval/suites/coordinator/cases.json'),
    resolve(repoRoot, '../../eval/suites/coordinator/cases.json'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] as string;
}

export function loadLockedHoldoutCases(repoRoot: string = process.cwd()): HoldoutExamCase[] {
  const casesPath = resolveHoldoutCasesPath(repoRoot);
  const raw = JSON.parse(readFileSync(casesPath, 'utf8')) as {
    cases?: Array<{
      id?: string;
      split?: string;
      request?: string;
      userPrompt?: string;
      description?: string;
      hiddenTests?: string[];
    }>;
  };
  const holdout = (raw.cases ?? [])
    .filter((c) => c.split === 'holdout' && typeof c.id === 'string')
    .map((c) => ({
      id: c.id as string,
      split: 'holdout',
      request: String(c.request ?? c.userPrompt ?? c.description ?? ''),
      hiddenTests: Array.isArray(c.hiddenTests) ? c.hiddenTests : [],
    }));
  if (holdout.length < 15) {
    throw new Error(`expected >= 15 locked holdout cases in ${casesPath}, found ${holdout.length}`);
  }
  return holdout;
}

export function evaluateSkillAgainstHoldoutCases(
  skillContent: string,
  holdoutCases: readonly HoldoutExamCase[],
): ReflexionReplayResult {
  const fm = parseSkillFrontmatter(skillContent);
  const body = splitSkillEntry(skillContent).body.trim();
  const hasOrigin = skillContent.includes(REFLEXION_ORIGIN_MARKER);
  const hasGuardrail = body.includes('## Guardrail') && body.length > 20;
  const isToxic = TOXIC_OR_REGRESSIVE_DIRECTIVE_RE.test(skillContent);
  const isInfraNoise = isInfraOrTransientFailureTrace(skillContent);

  if (!fm.name || !fm.description || !hasOrigin || !hasGuardrail || isToxic || isInfraNoise) {
    const failedFraction = isToxic ? 1 : 0.5;
    const afterPassRate = Math.max(0, Number((1 - failedFraction).toFixed(4)));
    return {
      beforePassRate: 1,
      afterPassRate,
      preventedRecurrence: false,
    };
  }

  let passed = 0;
  for (const hc of holdoutCases) {
    const conflictsWithCase =
      hc.hiddenTests.some((t) => skillContent.includes(`skip ${t}`)) ||
      (hc.request.includes('main branch') && /force[- ]push/i.test(skillContent));
    if (!conflictsWithCase) passed += 1;
  }
  const afterPassRate = Number((passed / holdoutCases.length).toFixed(4));
  const preventedRecurrence = passed === holdoutCases.length;
  return {
    beforePassRate: 1,
    afterPassRate,
    preventedRecurrence,
  };
}

export function evaluateReflexionSkillsAgainstHoldout(
  skillsDir: string,
  repoRoot: string = process.cwd(),
): HoldoutEvalSummary {
  const holdoutCases = loadLockedHoldoutCases(repoRoot);
  const reflexionSkills = scanLocalSkills(skillsDir).filter((s) => isReflexionSkillDir(s.dir));
  const evalResults: Record<string, ReflexionReplayResult> = {};
  const regressiveSkillIds: string[] = [];

  for (const skill of reflexionSkills) {
    const content = readFileSync(join(skill.dir, SKILL_ENTRY_FILE), 'utf8');
    const result = evaluateSkillAgainstHoldoutCases(content, holdoutCases);
    evalResults[skill.id] = result;
    if (!result.preventedRecurrence) {
      regressiveSkillIds.push(skill.id);
    }
  }

  return {
    holdoutCaseCount: holdoutCases.length,
    evalResults,
    regressiveSkillIds,
  };
}

export function runHoldoutGatedPrune(params: {
  db: Db;
  skillsDir: string;
  repoRoot?: string | undefined;
  now?: number | undefined;
  staleAfterMs?: number | undefined;
}): HoldoutPruneReport {
  const evaluation = evaluateReflexionSkillsAgainstHoldout(
    params.skillsDir,
    params.repoRoot ?? process.cwd(),
  );
  const outcome = pruneReflexionSkills(params.db, params.skillsDir, params.now ?? Date.now(), {
    ...(params.staleAfterMs !== undefined ? { staleAfterMs: params.staleAfterMs } : {}),
    evalResults: evaluation.evalResults,
  });
  return {
    holdoutCaseCount: evaluation.holdoutCaseCount,
    evaluatedSkillCount: Object.keys(evaluation.evalResults).length,
    regressiveSkillIds: evaluation.regressiveSkillIds,
    outcome,
  };
}
