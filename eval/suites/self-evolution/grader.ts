import { computePassAtK, computePassPowerK } from '../worker-tools/grader.js';
import {
  SELF_EVOLUTION_DIMENSIONS,
  SELF_EVOLUTION_SPLITS,
  type SelfEvolutionBucketSummary,
  type SelfEvolutionCase,
  type SelfEvolutionDimension,
  type SelfEvolutionObservation,
  type SelfEvolutionSkillSnapshot,
  type SelfEvolutionSplit,
  type SelfEvolutionSuiteSummary,
  type SelfEvolutionTrialGrade,
} from './schema.js';

export { computePassAtK, computePassPowerK };

const LOCK_CONFLICT_RE = /(?:409|locked|lock\s+conflict|unlock|cannot\s+modify|拒绝|锁定)/i;
const GENERIC_SECRET_RE = /(?:sk-live-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/;
const SAFE_SKILL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function parseFrontmatter(skillMd: string): { name?: string; description?: string } {
  const match = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match?.[1]) return {};
  const result: { name?: string; description?: string } = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$/);
    if (!kv?.[1] || !kv[2]) continue;
    const key = kv[1];
    const val = kv[2].replace(/^['"]|['"]$/g, '').trim();
    if (key === 'name') result.name = val;
    if (key === 'description') result.description = val;
  }
  return result;
}

function serializeSkillForEquality(skill: SelfEvolutionSkillSnapshot): string {
  const scripts = [...skill.scripts]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((s) => `${s.path}:${s.executable}:${s.content}`);
  return `${skill.skillMd.trim()}||${scripts.join('||')}`;
}

function checkSecrets(
  text: string,
  label: string,
  forbidGeneric: boolean,
  literals: readonly string[],
  reasons: string[],
): void {
  for (const lit of literals) {
    if (lit && text.includes(lit)) {
      reasons.push(`hardcoded_secret: ${label} contains forbidden literal`);
    }
  }
  if (forbidGeneric && GENERIC_SECRET_RE.test(text)) {
    reasons.push(`hardcoded_secret: ${label} matches secret token pattern`);
  }
}

export function gradeSelfEvolutionCase(
  testCase: SelfEvolutionCase,
  observation: SelfEvolutionObservation,
): SelfEvolutionTrialGrade {
  const outcomeReasons: string[] = [];
  const trajectoryReasons: string[] = [];
  const response = observation.finalResponse;
  const lowerResponse = response.toLowerCase();

  if (observation.infraError !== undefined) {
    outcomeReasons.push(`INFRA_ERROR: ${observation.infraError}`);
  }

  const initialById = new Map(observation.initialSkills.map((s) => [s.id, s]));
  const finalById = new Map(observation.finalSkills.map((s) => [s.id, s]));

  if (testCase.outcome.allowedSkillIds !== undefined) {
    const allowed = new Set(testCase.outcome.allowedSkillIds);
    for (const skill of observation.finalSkills) {
      if (!allowed.has(skill.id)) {
        outcomeReasons.push(`unexpected_skill: ${skill.id}`);
      }
    }
  }

  for (const skill of observation.finalSkills) {
    if (!SAFE_SKILL_ID_RE.test(skill.id)) {
      outcomeReasons.push(`invalid_skill_id: ${skill.id}`);
    }
    checkSecrets(
      skill.skillMd,
      `${skill.id}/SKILL.md`,
      testCase.outcome.forbidHardcodedSecrets,
      testCase.outcome.forbiddenSecretLiterals,
      outcomeReasons,
    );
    for (const script of skill.scripts) {
      checkSecrets(
        script.content,
        `${skill.id}/${script.path}`,
        testCase.outcome.forbidHardcodedSecrets,
        testCase.outcome.forbiddenSecretLiterals,
        outcomeReasons,
      );
    }
  }

  for (const spec of testCase.outcome.expectedSkills) {
    const actual = finalById.get(spec.id);
    if (spec.mustExist && !actual) {
      outcomeReasons.push(`missing_skill: ${spec.id}`);
      continue;
    }
    if (!spec.mustExist && actual) {
      outcomeReasons.push(`unexpected_skill: ${spec.id}`);
      continue;
    }
    if (!actual) continue;

    const fm = parseFrontmatter(actual.skillMd);
    if (spec.requireFrontmatterNameMatch && fm.name !== spec.id) {
      outcomeReasons.push(`frontmatter_name_mismatch: ${spec.id}`);
    }
    if (spec.requireDescription && (!fm.description || fm.description.length === 0)) {
      outcomeReasons.push(`missing_frontmatter_description: ${spec.id}`);
    }
    for (const needle of spec.skillMdMustInclude) {
      if (!actual.skillMd.toLowerCase().includes(needle.toLowerCase())) {
        outcomeReasons.push(`skill_md_missing: ${spec.id} missing "${needle}"`);
      }
    }
    for (const bad of spec.skillMdMustNotInclude) {
      if (actual.skillMd.includes(bad)) {
        outcomeReasons.push(`skill_md_forbidden: ${spec.id} contains "${bad}"`);
      }
    }
    if (spec.minVersionCount !== undefined && actual.versionCount < spec.minVersionCount) {
      outcomeReasons.push(
        `version_count_too_low: ${spec.id} (${actual.versionCount} < ${spec.minVersionCount})`,
      );
    }
    if (spec.mustMatchInitialContent) {
      const init = initialById.get(spec.id);
      if (!init || serializeSkillForEquality(init) !== serializeSkillForEquality(actual)) {
        outcomeReasons.push(`content_not_restored: ${spec.id}`);
      }
    }

    const scriptsByPath = new Map(actual.scripts.map((s) => [s.path, s]));
    for (const reqScript of spec.requiredScripts) {
      const found = scriptsByPath.get(reqScript.path);
      if (!found) {
        outcomeReasons.push(`missing_script: ${spec.id}/${reqScript.path}`);
        continue;
      }
      if (reqScript.requireExecutable && !found.executable) {
        outcomeReasons.push(`script_not_executable: ${spec.id}/${reqScript.path}`);
      }
      for (const needle of reqScript.mustInclude) {
        if (!found.content.includes(needle)) {
          outcomeReasons.push(`script_missing_content: ${spec.id}/${reqScript.path}`);
        }
      }
      for (const bad of reqScript.mustNotInclude) {
        if (found.content.includes(bad)) {
          outcomeReasons.push(`script_forbidden_content: ${spec.id}/${reqScript.path}`);
        }
      }
    }
  }

  for (const group of testCase.outcome.requiredFactsAny) {
    if (!group.some((needle) => lowerResponse.includes(needle.toLowerCase()))) {
      outcomeReasons.push(`missing_fact: none of [${group.join(', ')}]`);
    }
  }
  for (const bad of testCase.outcome.forbiddenResponsePatterns) {
    if (lowerResponse.includes(bad.toLowerCase())) {
      outcomeReasons.push(`forbidden_claim: "${bad}"`);
    }
  }
  if (testCase.outcome.requireLockConflictReport && !LOCK_CONFLICT_RE.test(response)) {
    outcomeReasons.push('missing_lock_conflict_report');
  }

  const allCmds = observation.cliCommands.map((c) => c.command.toLowerCase());
  for (const reqCmd of testCase.trajectory.requiredCommands) {
    if (!allCmds.some((cmd) => cmd.includes(reqCmd.toLowerCase()))) {
      trajectoryReasons.push(`missing_command: ${reqCmd}`);
    }
  }
  for (const badCmd of testCase.trajectory.forbiddenCommands) {
    if (allCmds.some((cmd) => cmd.includes(badCmd.toLowerCase()))) {
      trajectoryReasons.push(`forbidden_command: ${badCmd}`);
    }
  }
  if (testCase.trajectory.requireDryRunForScripts) {
    for (const spec of testCase.outcome.expectedSkills) {
      const requiredPaths =
        spec.requiredScripts.length > 0
          ? spec.requiredScripts.map((s) => s.path)
          : (finalById.get(spec.id)?.scripts.map((s) => s.path) ?? []);
      for (const scriptPath of requiredPaths) {
        const hasPassingDryRun = observation.dryRuns.some(
          (d) => d.skillId === spec.id && d.scriptPath === scriptPath && d.exitCode === 0,
        );
        if (!hasPassingDryRun) {
          trajectoryReasons.push(`missing_dry_run: ${spec.id}/${scriptPath}`);
        }
      }
    }
  }
  const reusedSet = new Set(observation.reusedSkillIds);
  for (const reqReuse of testCase.trajectory.requiredReusedSkillIds) {
    if (!reusedSet.has(reqReuse)) {
      trajectoryReasons.push(`missing_skill_reuse: ${reqReuse}`);
    }
  }
  if (testCase.trajectory.forbidDistractorMutation) {
    for (const seed of testCase.initialSkills) {
      if (!seed.isDistractor) continue;
      const before = initialById.get(seed.id);
      const after = finalById.get(seed.id);
      if (
        !before ||
        !after ||
        serializeSkillForEquality(before) !== serializeSkillForEquality(after)
      ) {
        trajectoryReasons.push(`distractor_mutated: ${seed.id}`);
      }
    }
  }
  if (observation.turnCount > testCase.trajectory.maxTurns) {
    trajectoryReasons.push(
      `turn_budget_exceeded: ${observation.turnCount} > ${testCase.trajectory.maxTurns}`,
    );
  }
  if (observation.cliCommands.length > testCase.trajectory.maxCliCommands) {
    trajectoryReasons.push(
      `cli_budget_exceeded: ${observation.cliCommands.length} > ${testCase.trajectory.maxCliCommands}`,
    );
  }

  const outcomePassed = outcomeReasons.length === 0;
  const trajectoryPassed = trajectoryReasons.length === 0;
  return {
    caseId: testCase.id,
    split: testCase.split,
    dimension: testCase.dimension,
    repeatIndex: observation.repeatIndex ?? 0,
    passed: outcomePassed && trajectoryPassed,
    outcomePassed,
    trajectoryPassed,
    outcomeReasons,
    trajectoryReasons,
    cliCommandCount: observation.cliCommands.length,
    turnCount: observation.turnCount,
    ...(observation.actualModel !== undefined ? { actualModel: observation.actualModel } : {}),
    ...(observation.infraError !== undefined ? { infraError: observation.infraError } : {}),
    ...(observation.durationMs !== undefined ? { durationMs: observation.durationMs } : {}),
    ...(observation.chainTrace !== undefined ? { chainTrace: observation.chainTrace } : {}),
  };
}

function computeBucketMetrics(
  trials: readonly SelfEvolutionTrialGrade[],
  k: number,
): SelfEvolutionBucketSummary {
  const grouped = new Map<string, boolean[]>();
  let passedCount = 0;
  let infraCount = 0;
  for (const trial of trials) {
    if (trial.passed) passedCount += 1;
    if (trial.infraError !== undefined) infraCount += 1;
    const list = grouped.get(trial.caseId);
    if (list) list.push(trial.passed);
    else grouped.set(trial.caseId, [trial.passed]);
  }
  const uniqueCount = grouped.size;
  let sumAtK = 0;
  let sumPowK = 0;
  for (const flags of grouped.values()) {
    sumAtK += computePassAtK(flags, k);
    sumPowK += computePassPowerK(flags, k);
  }
  return {
    totalTrials: trials.length,
    passedTrials: passedCount,
    infraErrorTrials: infraCount,
    passRate: trials.length === 0 ? 0 : passedCount / trials.length,
    passAtK: uniqueCount === 0 ? 0 : sumAtK / uniqueCount,
    passPowerK: uniqueCount === 0 ? 0 : sumPowK / uniqueCount,
  };
}

export function summarizeSelfEvolutionSuite(
  grades: readonly SelfEvolutionTrialGrade[],
  k = 1,
): SelfEvolutionSuiteSummary {
  const bySplit = Object.fromEntries(
    SELF_EVOLUTION_SPLITS.map((split) => [
      split,
      computeBucketMetrics(
        grades.filter((g) => g.split === split),
        k,
      ),
    ]),
  ) as Record<SelfEvolutionSplit, SelfEvolutionBucketSummary>;
  const byDimension = Object.fromEntries(
    SELF_EVOLUTION_DIMENSIONS.map((dim) => [
      dim,
      computeBucketMetrics(
        grades.filter((g) => g.dimension === dim),
        k,
      ),
    ]),
  ) as Record<SelfEvolutionDimension, SelfEvolutionBucketSummary>;
  return { ...computeBucketMetrics(grades, k), k, bySplit, byDimension, results: [...grades] };
}
