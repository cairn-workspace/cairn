export const EVAL_EVIDENCE_SCHEMA_VERSION = 'cairn-eval-evidence/1' as const;
export const DEFAULT_OPTION_B_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_MIN_EVIDENCE_REPEATS = 3;

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const DISALLOWED_MODEL_RE = /(?:^|[/:-])(?:mock|fake|stub|synthetic|dummy)(?:$|[/:-])/i;

export interface EvalEvidenceRunSample {
  repeatIndex: number;
  passed: boolean;
  infraError?: boolean;
}

export interface EvalEvidenceArmInput {
  gitSha: string;
  runs: readonly EvalEvidenceRunSample[];
}

export interface EvalEvidenceArmSummary {
  gitSha: string;
  total: number;
  passed: number;
  failed: number;
  infraError: number;
  passRate: number;
  runs: EvalEvidenceRunSample[];
}

export interface EvalEvidenceArtifact {
  schema: typeof EVAL_EVIDENCE_SCHEMA_VERSION;
  generatedAt: string;
  suite: string;
  model: string;
  repeats: number;
  before: EvalEvidenceArmSummary;
  after: EvalEvidenceArmSummary;
}

export interface BuildEvalEvidenceInput {
  suite: string;
  model: string;
  before: EvalEvidenceArmInput;
  after: EvalEvidenceArmInput;
  generatedAt?: string;
}

export interface ValidateEvalEvidenceOptions {
  expectedHeadSha?: string;
  minRepeats?: number;
}

export interface EvalEvidenceValidationResult {
  ok: boolean;
  errors: string[];
}

function summarizeArm(arm: EvalEvidenceArmInput): EvalEvidenceArmSummary {
  const runs = arm.runs.map((run) => ({
    repeatIndex: run.repeatIndex,
    passed: Boolean(run.passed),
    ...(run.infraError === true ? { infraError: true } : {}),
  }));
  const total = runs.length;
  const infraError = runs.filter((r) => r.infraError === true).length;
  const passed = runs.filter((r) => r.passed && r.infraError !== true).length;
  const failed = total - passed - infraError;
  return {
    gitSha: arm.gitSha.trim(),
    total,
    passed,
    failed,
    infraError,
    passRate: total > 0 ? passed / total : 0,
    runs,
  };
}

export function buildEvalEvidenceArtifact(input: BuildEvalEvidenceInput): EvalEvidenceArtifact {
  const before = summarizeArm(input.before);
  const after = summarizeArm(input.after);
  return {
    schema: EVAL_EVIDENCE_SCHEMA_VERSION,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    suite: input.suite.trim(),
    model: input.model.trim(),
    repeats: Math.min(before.total, after.total),
    before,
    after,
  };
}

function validateArm(
  label: 'before' | 'after',
  arm: EvalEvidenceArmSummary | undefined,
  minRepeats: number,
  errors: string[],
): void {
  if (!arm || typeof arm !== 'object') {
    errors.push(`${label} summary is missing`);
    return;
  }
  if (typeof arm.gitSha !== 'string' || !FULL_SHA_RE.test(arm.gitSha)) {
    errors.push(`${label}.gitSha must be a 40-character hex commit SHA`);
  }
  if (!Array.isArray(arm.runs) || arm.runs.length < minRepeats) {
    errors.push(`${label}.runs must contain at least ${minRepeats} repeats`);
  }
  if (Array.isArray(arm.runs) && arm.total !== arm.runs.length) {
    errors.push(
      `${label}.total (${arm.total}) does not match ${label}.runs.length (${arm.runs.length})`,
    );
  }
}

export function validateEvalEvidenceArtifact(
  artifact: Partial<EvalEvidenceArtifact> | null | undefined,
  options: ValidateEvalEvidenceOptions = {},
): EvalEvidenceValidationResult {
  const errors: string[] = [];
  const minRepeats = options.minRepeats ?? DEFAULT_MIN_EVIDENCE_REPEATS;

  if (!artifact || typeof artifact !== 'object') {
    return { ok: false, errors: ['evidence artifact must be an object'] };
  }
  if (artifact.schema !== EVAL_EVIDENCE_SCHEMA_VERSION) {
    errors.push(`schema must be "${EVAL_EVIDENCE_SCHEMA_VERSION}"`);
  }
  if (typeof artifact.suite !== 'string' || artifact.suite.trim() === '') {
    errors.push('suite must be a non-empty string');
  }
  if (
    typeof artifact.model !== 'string' ||
    artifact.model.trim() === '' ||
    DISALLOWED_MODEL_RE.test(artifact.model)
  ) {
    errors.push('model must be a real CLI model identifier (mocks/fakes are disallowed)');
  }
  if (typeof artifact.repeats !== 'number' || artifact.repeats < minRepeats) {
    errors.push(`repeats must be at least ${minRepeats}`);
  }

  validateArm('before', artifact.before, minRepeats, errors);
  validateArm('after', artifact.after, minRepeats, errors);

  if (options.expectedHeadSha !== undefined) {
    const expected = options.expectedHeadSha.trim().toLowerCase();
    const actual =
      typeof artifact.after?.gitSha === 'string' ? artifact.after.gitSha.trim().toLowerCase() : '';
    if (!FULL_SHA_RE.test(expected) || actual !== expected) {
      errors.push(`after.gitSha (${actual || 'missing'}) does not match HEAD (${expected})`);
    }
  }

  return { ok: errors.length === 0, errors };
}
