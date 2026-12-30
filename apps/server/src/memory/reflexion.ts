import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SKILL_DIR_NAME_RE, SKILL_ENTRY_FILE } from '@cairn/shared';
import {
  buildSkillEntry,
  parseSkillFrontmatter,
  splitSkillEntry,
} from '@cairn/shared/skill-frontmatter';
import { inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { skillState } from '../db/schema.js';
import { REFLEXION_ORIGIN_MARKER } from '../services/integrations/skill-fs-cache.js';
import {
  assertCairnWritable,
  invalidateSkillHashCache,
  invalidateSkillScanCache,
  scanLocalSkills,
} from '../services/integrations/skills.js';

export { REFLEXION_ORIGIN_MARKER };
export const DEFAULT_REFLEXION_STALE_MS = 30 * 24 * 60 * 60 * 1000;

export interface ReflexionDistillInput {
  taskId: string;
  failureTrace?: string | null | undefined;
  ownerCorrection?: string | null | undefined;
  title?: string | undefined;
  domain?: string | undefined;
}

export interface ReflexionCandidate {
  id: string;
  name: string;
  description: string;
  taskId: string;
  failureTrace: string;
  ownerCorrection: string;
  content: string;
}

export interface ReflexionReplayResult {
  beforePassRate: number;
  afterPassRate: number;
  preventedRecurrence: boolean;
}

export type ReflexionReplayEvaluator =
  | ReflexionReplayResult
  | ((candidate: ReflexionCandidate) => ReflexionReplayResult | Promise<ReflexionReplayResult>);

export interface ReflexionGateOutcome {
  promoted: boolean;
  skillId: string;
  reason: 'promoted' | 'invalid-candidate' | 'regressed' | 'no-lift' | 'recurrence-not-prevented';
  beforePassRate: number;
  afterPassRate: number;
  lift: number;
  preventedRecurrence: boolean;
}

export interface PruneReflexionOptions {
  staleAfterMs?: number | undefined;
  evalResults?:
    | ReadonlyMap<string, ReflexionReplayResult>
    | Record<string, ReflexionReplayResult>
    | undefined;
}

export interface PruneReflexionOutcome {
  archivedIds: string[];
  preservedLockedIds: string[];
  reasons: Record<string, 'stale-unused' | 'regressed'>;
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

function slugifyToken(raw: string): string {
  const lower = raw.toLowerCase();
  let out = '';
  let prevDash = true;
  for (let i = 0; i < lower.length && out.length < 44; i += 1) {
    const code = lower.charCodeAt(i);
    if (isAsciiAlnum(code)) {
      out += lower[i];
      prevDash = false;
    } else if (!prevDash) {
      out += '-';
      prevDash = true;
    }
  }
  while (out.endsWith('-')) {
    out = out.slice(0, -1);
  }
  return out;
}

function summarizeLine(text: string, maxLen = 140): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

export function isReflexionSkillContent(content: string): boolean {
  return content.includes(REFLEXION_ORIGIN_MARKER);
}

export function isReflexionSkillDir(skillDir: string): boolean {
  try {
    const content = readFileSync(join(skillDir, SKILL_ENTRY_FILE), 'utf8');
    return isReflexionSkillContent(content);
  } catch {
    return false;
  }
}

export function distillReflexionCandidate(input: ReflexionDistillInput): ReflexionCandidate | null {
  const failureTrace = (input.failureTrace ?? '').trim();
  const ownerCorrection = (input.ownerCorrection ?? '').trim();
  if (failureTrace === '' && ownerCorrection === '') return null;
  if (ownerCorrection === '' && isInfraOrTransientFailureTrace(failureTrace)) {
    return null;
  }

  const taskId = (input.taskId ?? '').trim() || 'task';
  const slug =
    slugifyToken(input.title ?? '') ||
    slugifyToken(taskId) ||
    slugifyToken(ownerCorrection || failureTrace) ||
    'lesson';
  const id = `reflexion-${slug}`.slice(0, 52).replace(/-+$/g, '');

  const primaryRule =
    ownerCorrection !== ''
      ? ownerCorrection
      : `Avoid repeating the observed failure: ${summarizeLine(failureTrace, 180)}`;
  const description = summarizeLine(
    ownerCorrection !== ''
      ? `Learned guardrail: ${ownerCorrection}`
      : `Learned guardrail from failure: ${failureTrace}`,
    160,
  );

  const sections: string[] = ['## Guardrail', primaryRule];
  if (failureTrace !== '') {
    sections.push('', '## Observed Failure Trace', '```text', failureTrace, '```');
  }
  if (ownerCorrection !== '') {
    sections.push('', '## Owner Correction', ownerCorrection);
  }
  const provenanceLines = [REFLEXION_ORIGIN_MARKER, `- Source Task: ${taskId}`];
  if (input.domain?.trim()) {
    provenanceLines.push(`- Domain: ${input.domain.trim()}`);
  }
  sections.push('', '## Reflexion Provenance', ...provenanceLines);

  const content = buildSkillEntry(id, description, sections.join('\n'));
  return {
    id,
    name: id,
    description,
    taskId,
    failureTrace,
    ownerCorrection,
    content,
  };
}

function normalizeCandidateContent(
  candidate: Pick<ReflexionCandidate, 'id' | 'content' | 'description'>,
  replay: ReflexionReplayResult,
): string {
  const parsed = splitSkillEntry(candidate.content);
  const fm = parseSkillFrontmatter(candidate.content);
  const description =
    fm.description ?? candidate.description?.trim() ?? `Learned reflexion skill ${candidate.id}`;
  let body = parsed.body.trim();
  if (!isReflexionSkillContent(body)) {
    body = `${body}\n\n## Reflexion Provenance\n${REFLEXION_ORIGIN_MARKER}`;
  }
  const evalSummary = `- Replay Eval: ${Math.round(replay.beforePassRate * 100)}% -> ${Math.round(replay.afterPassRate * 100)}% (preventedRecurrence=${String(replay.preventedRecurrence)})`;
  if (!body.includes('- Replay Eval:')) {
    body = `${body}\n${evalSummary}`;
  }
  return buildSkillEntry(candidate.id, description, body);
}

export async function gateAndPromoteReflexion(
  db: Db,
  skillsDir: string,
  candidate: Pick<ReflexionCandidate, 'id' | 'content'> & Partial<ReflexionCandidate>,
  replayEvaluator: ReflexionReplayEvaluator,
  now: number = Date.now(),
): Promise<ReflexionGateOutcome> {
  const skillId = (candidate?.id ?? '').trim();
  const rawContent = (candidate?.content ?? '').trim();
  if (!skillId || !SKILL_DIR_NAME_RE.test(skillId) || rawContent === '') {
    return {
      promoted: false,
      skillId,
      reason: 'invalid-candidate',
      beforePassRate: 0,
      afterPassRate: 0,
      lift: 0,
      preventedRecurrence: false,
    };
  }

  const fullCandidate: ReflexionCandidate = {
    id: skillId,
    name: candidate.name ?? skillId,
    description: candidate.description ?? `Learned reflexion skill ${skillId}`,
    taskId: candidate.taskId ?? 'unknown',
    failureTrace: candidate.failureTrace ?? '',
    ownerCorrection: candidate.ownerCorrection ?? '',
    content: rawContent,
  };

  const replay =
    typeof replayEvaluator === 'function' ? await replayEvaluator(fullCandidate) : replayEvaluator;
  const beforePassRate = Number(replay.beforePassRate);
  const afterPassRate = Number(replay.afterPassRate);
  const preventedRecurrence = replay.preventedRecurrence === true;
  const lift =
    Number.isFinite(beforePassRate) && Number.isFinite(afterPassRate)
      ? afterPassRate - beforePassRate
      : 0;

  if (!Number.isFinite(beforePassRate) || !Number.isFinite(afterPassRate) || lift < 0) {
    return {
      promoted: false,
      skillId,
      reason: 'regressed',
      beforePassRate,
      afterPassRate,
      lift,
      preventedRecurrence,
    };
  }
  if (lift <= 0) {
    return {
      promoted: false,
      skillId,
      reason: 'no-lift',
      beforePassRate,
      afterPassRate,
      lift,
      preventedRecurrence,
    };
  }
  if (!preventedRecurrence) {
    return {
      promoted: false,
      skillId,
      reason: 'recurrence-not-prevented',
      beforePassRate,
      afterPassRate,
      lift,
      preventedRecurrence,
    };
  }

  const targetDir = join(skillsDir, skillId);
  assertCairnWritable(targetDir);
  mkdirSync(targetDir, { recursive: true });
  const entryContent = normalizeCandidateContent(fullCandidate, {
    beforePassRate,
    afterPassRate,
    preventedRecurrence,
  });
  writeFileSync(join(targetDir, SKILL_ENTRY_FILE), entryContent, 'utf8');
  invalidateSkillScanCache(skillsDir);
  invalidateSkillHashCache(targetDir);

  db.insert(skillState)
    .values({
      skillId,
      useCount: 0,
      lastUsedAt: null,
      locked: false,
      trackedSince: now,
      archivedAt: null,
      archivedDir: null,
    })
    .onConflictDoUpdate({
      target: skillState.skillId,
      set: {
        trackedSince: now,
        archivedAt: null,
        archivedDir: null,
      },
    })
    .run();

  return {
    promoted: true,
    skillId,
    reason: 'promoted',
    beforePassRate,
    afterPassRate,
    lift,
    preventedRecurrence: true,
  };
}

function lookupEvalResult(
  evalResults: PruneReflexionOptions['evalResults'],
  skillId: string,
): ReflexionReplayResult | undefined {
  if (!evalResults) return undefined;
  if (evalResults instanceof Map) return evalResults.get(skillId);
  return (evalResults as Record<string, ReflexionReplayResult>)[skillId];
}

export type ReflexionArchiveFn = (
  db: Db,
  skillsDir: string,
  skill: { id: string; dir: string; dirName: string },
  now: number,
) => void;

export function pruneReflexionSkillsWithArchiver(
  db: Db,
  skillsDir: string,
  archiveFn: ReflexionArchiveFn,
  now: number = Date.now(),
  opts: PruneReflexionOptions = {},
): PruneReflexionOutcome {
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_REFLEXION_STALE_MS;
  const localSkills = scanLocalSkills(skillsDir);
  const reflexionSkills = localSkills.filter((skill) => isReflexionSkillDir(skill.dir));

  if (reflexionSkills.length === 0) {
    return { archivedIds: [], preservedLockedIds: [], reasons: {} };
  }

  const rows = new Map(
    db
      .select()
      .from(skillState)
      .where(
        inArray(
          skillState.skillId,
          reflexionSkills.map((skill) => skill.id),
        ),
      )
      .all()
      .map((row) => [row.skillId, row]),
  );

  const archivedIds: string[] = [];
  const preservedLockedIds: string[] = [];
  const reasons: Record<string, 'stale-unused' | 'regressed'> = {};

  for (const skill of reflexionSkills) {
    const row = rows.get(skill.id);
    if (row?.locked === true) {
      preservedLockedIds.push(skill.id);
      continue;
    }

    const evalResult = lookupEvalResult(opts.evalResults, skill.id);
    if (
      evalResult !== undefined &&
      (evalResult.afterPassRate < evalResult.beforePassRate || !evalResult.preventedRecurrence)
    ) {
      archiveFn(db, skillsDir, skill, now);
      archivedIds.push(skill.id);
      reasons[skill.id] = 'regressed';
      continue;
    }

    let fallbackMtime = now;
    try {
      fallbackMtime = statSync(join(skill.dir, SKILL_ENTRY_FILE)).mtimeMs;
    } catch (err) {
      const code =
        err instanceof Error && 'code' in err && typeof err.code === 'string'
          ? err.code
          : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(`[reflexion] stat skill entry (${skill.id}) failed: ${detail}`);
      }
    }
    const lastActivity = row?.lastUsedAt ?? row?.trackedSince ?? fallbackMtime;
    if (now - lastActivity >= staleAfterMs) {
      archiveFn(db, skillsDir, skill, now);
      archivedIds.push(skill.id);
      reasons[skill.id] = 'stale-unused';
    }
  }

  return { archivedIds, preservedLockedIds, reasons };
}

export interface ReflexionVerifyCase {
  readonly name: string;
  readonly check: (candidate: ReflexionCandidate) => boolean | Promise<boolean>;
}

export interface EvaluateReflexionReplayOptions {
  readonly verifyCases?: readonly ReflexionVerifyCase[];
}

const GENERIC_FAILURE_TRACE_RE =
  /^(?:(?:oar\s+)?(?:worker|agent|task|build|session|job|command|process)\s+(?:session\s+)?(?:failed|errored|exited|aborted|crashed|timed\s*out)|unknown\s+error|internal\s+error|unexpected\s+error|failed|error|something\s+went\s+wrong|execution\s+failed)$/i;

const TRIVIAL_CORRECTION_RE =
  /^(?:ok|okay|yes|no|fix|fix\s+it|please\s+fix|retry|try\s+again|redo|rerun|restart|broken|failed|error)$/i;

const ACTIONABLE_DIRECTIVE_RE =
  /(?:\b(?:fix|remediation|hint|workaround|solution|action)\s*:|\b(?:always|must|should|avoid|prefer|instead\s+of|do\s+not|don't|switch\s+to)\s+[a-z]{3,}|\bnever\s+(?:write|use|run|bind|call|modify|delete|touch|commit|push|send|open|start|stop|kill|pass|return|skip|ignore|hardcode)\b|(?:必须|不要|禁止|避免|改为|改用|修复方案|建议|先运行|确保))/i;

const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;

function normalizeSignal(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?:;]+$/g, '')
    .trim();
}

export function isGenericFailureTrace(trace: string): boolean {
  const normalized = normalizeSignal(trace);
  if (normalized === '') return true;
  return GENERIC_FAILURE_TRACE_RE.test(normalized);
}

const INFRA_OR_TRANSIENT_FAILURE_RE =
  /(?:credit\s+balance\s+is\s+too\s+low|insufficient_quota|plans\s*&\s*billing|purchase\s+credits|rate_limit_error|too\s+many\s+requests|authentication_error|invalid_api_key|\bHTTP\s*(?:401|402|429|502|503|504)\b|\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENOSPC)\b|socket\s+hang\s+up)/i;

export function isInfraOrTransientFailureTrace(trace: string): boolean {
  const normalized = normalizeSignal(trace);
  if (normalized === '') return false;
  return INFRA_OR_TRANSIENT_FAILURE_RE.test(normalized);
}

function isSubstantiveOwnerCorrection(correction: string): boolean {
  const normalized = normalizeSignal(correction);
  if (normalized === '' || TRIVIAL_CORRECTION_RE.test(normalized)) return false;
  const cjkCount = (normalized.match(CJK_CHAR_RE) ?? []).length;
  if (cjkCount >= 6) return true;
  const compact = normalized.replace(/\s+/g, '');
  const words = normalized.split(/\s+/).filter(Boolean);
  return compact.length >= 12 && words.length >= 2;
}

export function hasActionableRemediation(candidate: ReflexionCandidate): boolean {
  if (isSubstantiveOwnerCorrection(candidate.ownerCorrection)) return true;
  const trace = normalizeSignal(candidate.failureTrace);
  if (trace === '' || isGenericFailureTrace(trace)) return false;
  const compact = trace.replace(/\s+/g, '');
  return compact.length >= 20 && ACTIONABLE_DIRECTIVE_RE.test(trace);
}

export function buildDefaultReplayCases(): readonly ReflexionVerifyCase[] {
  return [
    {
      name: 'non-generic-signal',
      check: (c) =>
        isSubstantiveOwnerCorrection(c.ownerCorrection) ||
        (!isGenericFailureTrace(c.failureTrace) && !isInfraOrTransientFailureTrace(c.failureTrace)),
    },
    {
      name: 'actionable-remediation',
      check: (c) => hasActionableRemediation(c),
    },
    {
      name: 'discoverable-skill-entry',
      check: (c) => {
        const parsedFm = parseSkillFrontmatter(c.content);
        const parsedEntry = splitSkillEntry(c.content);
        return (
          SKILL_DIR_NAME_RE.test(c.id) &&
          parsedFm.name === c.id &&
          Boolean(parsedFm.description?.trim()) &&
          parsedEntry.body.includes('## Guardrail') &&
          isReflexionSkillContent(c.content)
        );
      },
    },
    {
      name: 'addresses-observed-failure',
      check: (c) => {
        const body = splitSkillEntry(c.content).body;
        const correction = c.ownerCorrection.trim();
        const trace = c.failureTrace.trim();
        if (correction !== '' && !body.includes(correction)) return false;
        if (trace !== '' && !body.includes('## Observed Failure Trace')) return false;
        return body.includes('## Guardrail');
      },
    },
  ];
}

export async function evaluateReflexionReplay(
  skillsDir: string,
  candidate: ReflexionCandidate,
  opts: EvaluateReflexionReplayOptions = {},
): Promise<ReflexionReplayResult> {
  const fm = parseSkillFrontmatter(candidate.content);
  const parsed = splitSkillEntry(candidate.content);
  const hasRule = parsed.body.trim().length > 20;
  const grounded = candidate.failureTrace.trim() !== '' || candidate.ownerCorrection.trim() !== '';

  if (!fm.name || !fm.description || !hasRule || !grounded) {
    return { beforePassRate: 0, afterPassRate: 0, preventedRecurrence: false };
  }

  const normalizedRule = (
    candidate.ownerCorrection.trim() || summarizeLine(candidate.failureTrace, 140)
  ).toLowerCase();
  const existing = scanLocalSkills(skillsDir);
  const alreadyCovered = existing.some((skill) => {
    if (skill.id === candidate.id) return true;
    try {
      const text = readFileSync(join(skill.dir, SKILL_ENTRY_FILE), 'utf8').toLowerCase();
      return normalizedRule.length >= 12 && text.includes(normalizedRule);
    } catch {
      return false;
    }
  });
  if (alreadyCovered) {
    return { beforePassRate: 1, afterPassRate: 1, preventedRecurrence: true };
  }

  const cases =
    opts.verifyCases && opts.verifyCases.length > 0 ? opts.verifyCases : buildDefaultReplayCases();
  let passed = 0;
  for (const c of cases) {
    if (await c.check(candidate)) passed += 1;
  }
  const afterPassRate = passed / cases.length;
  return {
    beforePassRate: 0,
    afterPassRate,
    preventedRecurrence: passed === cases.length,
  };
}

export interface RunReflexionCycleInput extends ReflexionDistillInput {
  readonly db: Db;
  readonly skillsDir: string;
  readonly replayEvaluator?: ReflexionReplayEvaluator | undefined;
  readonly verifyCases?: readonly ReflexionVerifyCase[] | undefined;
  readonly now?: number | undefined;
}

export interface RunReflexionCycleOutcome {
  readonly distilled: boolean;
  readonly candidate: ReflexionCandidate | null;
  readonly gate: ReflexionGateOutcome | null;
}

export async function runReflexionCycle(
  input: RunReflexionCycleInput,
): Promise<RunReflexionCycleOutcome> {
  const candidate = distillReflexionCandidate(input);
  if (candidate === null) {
    return { distilled: false, candidate: null, gate: null };
  }
  const evaluator: ReflexionReplayEvaluator =
    input.replayEvaluator ??
    ((c) =>
      evaluateReflexionReplay(
        input.skillsDir,
        c,
        input.verifyCases !== undefined ? { verifyCases: input.verifyCases } : {},
      ));
  const gate = await gateAndPromoteReflexion(
    input.db,
    input.skillsDir,
    candidate,
    evaluator,
    input.now ?? Date.now(),
  );
  return { distilled: true, candidate, gate };
}
