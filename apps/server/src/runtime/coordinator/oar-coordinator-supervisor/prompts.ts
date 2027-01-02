import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatGlobalInstructionBackfillPrompt } from '@cairn/oar-runtime';
import {
  buildVoiceModeSystemPromptOverlay,
  REPLY_UI_VS_HTML_PROMPT,
  redactSecrets,
  STEP_DESCRIPTION_PROMPT,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { formatTopModelsPromptSection } from '../../../accounts/providers/top-models.js';
import type { Db } from '../../../db/client.js';
import { chiefMessage, project } from '../../../db/schema.js';
import { scanLocalSkills } from '../../../integrations/skills.js';
import { getTeamGlobalInstructions } from '../../../integrations/skills-sync.js';
import { nowMs } from '../../../lib/ids.js';
import { formatMachinesRoutingPromptSection } from '../../../machines/machine-health.js';
import { memoryScopeRoot, readMemoryDocument } from '../../../memory/memory-files.js';
import {
  freezeSessionMemoryPrefix,
  type MemoryPromptEntry,
  resolveSessionMemoryPrompt,
} from '../../../memory/memory-prefix-cache.js';
import {
  COORDINATOR_MODEL_CHOICE_NOTE,
  COORDINATOR_PROTOCOL_PROMPT,
  coordinatorAccountsExhaustedMessage,
  formatCoordinatorColdStartHandoff,
  formatCoordinatorHandoffSummary,
  formatCoordinatorMemoryTail,
  formatCoordinatorTeamSkillsCatalog,
  formatCoordinatorToolsChangedNotice,
  MARKED_SENTENCE_PROMPT,
  SUGGESTED_REPLIES_PROMPT,
  TURN_CLOSING_PROMPT,
  withCoordinatorHandoff,
} from '../../../prompts/coordinator.js';
import { formatCoordinatorWakeTurnPrompt } from '../../../prompts/coordinator-wakes.js';
import {
  compactionStateBlock,
  earlierSummariesBlock,
  summarizedUntil,
} from '../../../runtime/conversations/compaction-state.js';
import { formatShadowIncrementalTurns } from '../../../runtime/conversations/shadow-compaction.js';
import { buildOarAppendSystemPrompt } from '../../../runtime/oar/oar-control-plane-hooks.js';
import {
  WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../../../runtime/oar/worker-artifact-check.js';
import { buildCoordinatorShipPromptSection } from '../../../runtime/tasks/task-ship.js';
import { formatWorkspaceProjectsPromptSection } from '../../../state/projects/project-instructions.js';
import { askQuestionContentOf } from '../coordinator-question-store.js';
import { assertCoordinatorStablePrefix } from '../prompt-split.js';
import {
  formatSettledCoordinatorDecision,
  formatSettledWorkerDecision,
  settledWorkerDecisionsBlock,
} from '../settled-worker-decisions.js';
import {
  currentTopModelsSnapshot,
  formatTopModelsChangedNotice,
  type TopModelsPromptSnapshot,
} from './top-models-sync.js';
import type {
  AppendSystemPromptLoader,
  CoordinatorTurnInput,
  ManagedThreadSession,
  SupervisorState,
} from './types.js';

export {
  coordinatorAccountsExhaustedMessage,
  formatCoordinatorToolsChangedNotice as formatToolsChangedNotice,
  withCoordinatorHandoff as withHandoff,
};

export function isThinkingSignatureMismatchError(error: string | undefined): boolean {
  if (!error) return false;
  return (
    /invalid\s+`?signature`?\s+in\s+`?thinking`?\s+block/i.test(error) ||
    /bound to a different conversation/i.test(error) ||
    /prefix_mismatch_behavior/i.test(error)
  );
}

function extractMessageText(rawContent: unknown): string | null {
  let parsed: unknown = rawContent;
  if (typeof rawContent === 'string') {
    const trimmed = rawContent.trim();
    if (trimmed === '') return null;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed;
    }
  }
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (Array.isArray(parsed)) {
    const text = parsed
      .map((block) =>
        block !== null &&
        typeof block === 'object' &&
        'text' in block &&
        typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : '',
      )
      .join('\n')
      .trim();
    return text === '' ? null : text;
  }
  const card = askQuestionContentOf(rawContent);
  if (card !== null)
    return formatSettledWorkerDecision(card) ?? formatSettledCoordinatorDecision(card);
  return null;
}

const HANDOFF_SUMMARIZED = { chars: 10_000, messageChars: 1200 };
const HANDOFF_FULL = { chars: 60_000, messageChars: 6000 };
const HANDOFF_PAGE_ROWS = 100;

function handoffEntry(row: { role: string; content: unknown }, maxChars: number): string | null {
  if (row.role === 'system') return null;
  const text = extractMessageText(row.content);
  if (text === null) return null;
  const redacted = String(redactSecrets(text).value ?? '').trim();
  if (redacted === '') return null;
  const capped = redacted.length > maxChars ? `${redacted.slice(0, maxChars)}…` : redacted;
  return `${row.role === 'user' ? 'User' : 'Assistant'}: ${capped}`;
}

function newestHandoffEntries(
  db: Db,
  threadId: string,
  since: number | null,
): { readonly entries: string[]; readonly cut: boolean } {
  const summarized = summarizedUntil(db, threadId) ?? Number.NEGATIVE_INFINITY;
  const newestFirst: string[] = [];
  let totalChars = 0;
  for (let offset = 0; ; offset += HANDOFF_PAGE_ROWS) {
    const rows = db
      .select({
        role: chiefMessage.role,
        content: chiefMessage.content,
        createdAt: chiefMessage.createdAt,
      })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          since === null ? undefined : gt(chiefMessage.createdAt, since),
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(HANDOFF_PAGE_ROWS)
      .offset(offset)
      .all();
    for (const row of rows) {
      const limit = row.createdAt > summarized ? HANDOFF_FULL : HANDOFF_SUMMARIZED;
      const entry = handoffEntry(row, limit.messageChars);
      if (entry === null) continue;
      if (totalChars + entry.length > limit.chars) {
        return { entries: newestFirst.reverse(), cut: limit === HANDOFF_FULL };
      }
      newestFirst.push(entry);
      totalChars += entry.length;
    }
    if (rows.length < HANDOFF_PAGE_ROWS) return { entries: newestFirst.reverse(), cut: false };
  }
}

export function handoffIsCut(db: Db, threadId: string): boolean {
  return newestHandoffEntries(db, threadId, null).cut;
}

export function buildHandoffSummaryForThread(
  db: Db,
  threadId: string,
  since: number | null = null,
): string | null {
  return formatCoordinatorHandoffSummary(newestHandoffEntries(db, threadId, since).entries);
}

export function buildColdStartHandoff(
  db: Db,
  teamId: string,
  threadId: string,
  since: number | null = null,
): string | null {
  return formatCoordinatorColdStartHandoff({
    state: compactionStateBlock(db, { teamId, threadId }),
    earlier: earlierSummariesBlock(db, threadId, since),
    summary: buildHandoffSummaryForThread(db, threadId, since),
  });
}

export function formatTurnPrompt(input: CoordinatorTurnInput): string {
  const checkReminder =
    input.kind === 'worker_completion' && !input.prompt.includes(WORKER_ARTIFACT_CHECK_HEADER)
      ? `\n${WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER}`
      : '';
  return formatCoordinatorWakeTurnPrompt({
    kind: input.kind,
    prompt: input.prompt,
    checkReminder,
  });
}

export function toolSnapshotPath(streamsDir: string, sessionId: string): string {
  return join(streamsDir, `${sessionId}.tools.json`);
}

export function readToolSnapshot(filePath: string): readonly string[] | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { tools?: unknown };
    if (!Array.isArray(parsed.tools)) return null;
    return parsed.tools.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return null;
  }
}

export function writeToolSnapshot(filePath: string, tools: readonly string[]): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify({ tools })}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

const MEMORY_PROMPT_MAX_LINES = 200;
const MEMORY_PROMPT_MAX_BYTES = 25 * 1024;

function truncateUtf8Safe(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function boundMemoryPrompt(raw: string): string {
  const redacted = String(redactSecrets(raw).value ?? '').trim();
  if (redacted === '') return '';
  const lines = redacted.split(/\r\n|\r|\n/).slice(0, MEMORY_PROMPT_MAX_LINES);
  let out = lines.join('\n');
  if (Buffer.byteLength(out, 'utf8') > MEMORY_PROMPT_MAX_BYTES) {
    out = truncateUtf8Safe(out, MEMORY_PROMPT_MAX_BYTES);
  }
  return out;
}

function summarizeSkillDescription(description: string | null | undefined): string {
  const clean = (description ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= 60) return clean;
  return `${clean.slice(0, 57).trimEnd()}...`;
}

function formatTeamSkillsCatalog(skillsDir?: string): string {
  if (!skillsDir) return '';
  try {
    const skills = scanLocalSkills(skillsDir);
    return formatCoordinatorTeamSkillsCatalog(
      skills.map((sk) => ({
        id: sk.id,
        summary: summarizeSkillDescription(sk.description),
      })),
    );
  } catch {
    return '';
  }
}

function readMemoryPromptEntries(
  dataDir: string | undefined,
  args: { readonly teamId: string; readonly projectId: string | null; readonly skillsDir?: string },
): MemoryPromptEntry[] {
  const entries: MemoryPromptEntry[] = [];
  if (dataDir !== undefined) {
    const teamMem = readMemoryDocument(
      dataDir,
      { teamId: args.teamId, projectId: null },
      WORKSPACE_MARKERS.memoryIndex,
    );
    if (teamMem !== null) {
      const bounded = boundMemoryPrompt(teamMem.content);
      if (bounded !== '') entries.push({ title: 'Team Memory (MEMORY.md)', content: bounded });
    }
    if (args.projectId !== null) {
      const projectMem = readMemoryDocument(
        dataDir,
        { teamId: args.teamId, projectId: args.projectId },
        WORKSPACE_MARKERS.memoryIndex,
      );
      if (projectMem !== null) {
        const bounded = boundMemoryPrompt(projectMem.content);
        if (bounded !== '') entries.push({ title: 'Project Memory (MEMORY.md)', content: bounded });
      }
    }
  }
  const skillsCatalog = formatTeamSkillsCatalog(args.skillsDir);
  if (skillsCatalog !== '') {
    entries.push({ title: 'Team Skills (cairn MCP)', content: skillsCatalog });
  }
  return entries;
}

function formatMemoryTail(tailEntries: readonly MemoryPromptEntry[]): string | null {
  return formatCoordinatorMemoryTail(tailEntries);
}

export function memoryFileStatFingerprint(
  dataDir: string | undefined,
  scope: { readonly teamId: string; readonly projectId: string | null },
): string {
  if (dataDir === undefined) return 'none';
  try {
    const st = statSync(join(memoryScopeRoot(dataDir, scope), WORKSPACE_MARKERS.memoryIndex));
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return 'missing';
  }
}

export function projectRowFingerprint(db: Db, projectId: string | null): string {
  if (projectId === null) return 'none';
  const row = db
    .select({
      name: project.name,
      instructions: project.instructions,
      shipInstruction: project.shipInstruction,
      repositories: project.repositories,
      archivedAt: project.archivedAt,
    })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  if (row === undefined) return 'missing';
  return JSON.stringify(row);
}

export function defaultAppendSystemPromptLoader(
  db: Db,
  dataDir?: string,
  skillsDir?: string,
): AppendSystemPromptLoader {
  const promptCache = new Map<string, { readonly fingerprint: string; readonly prompt: string }>();
  return ({ teamId, projectId, runtime, voiceMode, voiceLanguage }) => {
    assertCoordinatorStablePrefix(COORDINATOR_PROTOCOL_PROMPT);
    assertCoordinatorStablePrefix(TURN_CLOSING_PROMPT);
    const voiceOverlay = buildVoiceModeSystemPromptOverlay({
      active: voiceMode === true,
      preferredLanguage: voiceLanguage,
    });
    const globalInstructionsBackfill =
      runtime !== undefined
        ? formatGlobalInstructionBackfillPrompt(
            runtime,
            getTeamGlobalInstructions(db, teamId).content,
          )
        : { prompt: null, sourcePath: null, skippedReason: 'native' as const, contentHash: null };
    const cacheKey = `${teamId}\0${projectId ?? ''}\0${globalInstructionsBackfill.skippedReason === 'native' ? 'native' : 'backfill'}\0${voiceOverlay !== null ? (voiceLanguage ?? 'voice') : ''}`;
    const teamMemFp = memoryFileStatFingerprint(dataDir, { teamId, projectId: null });
    const projMemFp =
      projectId !== null ? memoryFileStatFingerprint(dataDir, { teamId, projectId }) : 'none';
    const skillsCatalog = formatTeamSkillsCatalog(skillsDir);
    const projDbFp = projectRowFingerprint(db, projectId);
    const workspaceProjectsSection = formatWorkspaceProjectsPromptSection(db, teamId, projectId);
    const shipRules = buildCoordinatorShipPromptSection(db, teamId, projectId);
    const topModelsSection = formatTopModelsPromptSection(db, teamId, {
      includeRoleMetadata: true,
    });
    const machinesSection = formatMachinesRoutingPromptSection(db, teamId);
    const fingerprint = [
      teamMemFp,
      projMemFp,
      skillsCatalog,
      projDbFp,
      workspaceProjectsSection,
      shipRules,
      topModelsSection,
      machinesSection,
      globalInstructionsBackfill.contentHash ?? 'none',
    ].join('\0');
    const cached = promptCache.get(cacheKey);
    if (cached !== undefined && cached.fingerprint === fingerprint) {
      return cached.prompt;
    }

    const sections: string[] = [
      COORDINATOR_PROTOCOL_PROMPT,
      COORDINATOR_MODEL_CHOICE_NOTE,
      REPLY_UI_VS_HTML_PROMPT,
      STEP_DESCRIPTION_PROMPT,
      TURN_CLOSING_PROMPT,
      MARKED_SENTENCE_PROMPT,
      SUGGESTED_REPLIES_PROMPT,
      ...(globalInstructionsBackfill.prompt !== null ? [globalInstructionsBackfill.prompt] : []),
    ];
    if (dataDir) {
      const teamMem = readMemoryDocument(
        dataDir,
        { teamId, projectId: null },
        WORKSPACE_MARKERS.memoryIndex,
      );
      if (teamMem !== null) {
        const bounded = boundMemoryPrompt(teamMem.content);
        if (bounded !== '') {
          sections.push(`## Team Memory (MEMORY.md)\n${bounded}`);
        }
      }
      if (projectId !== null) {
        const projMem = readMemoryDocument(
          dataDir,
          { teamId, projectId },
          WORKSPACE_MARKERS.memoryIndex,
        );
        if (projMem !== null) {
          const bounded = boundMemoryPrompt(projMem.content);
          if (bounded !== '') {
            sections.push(`## Project Memory (MEMORY.md)\n${bounded}`);
          }
        }
      }
    }
    if (skillsCatalog !== '') {
      sections.push(`## Team Skills (cairn MCP)\n${skillsCatalog}`);
    }
    const built = buildOarAppendSystemPrompt(db, {
      teamId,
      agentId: null,
      projectId,
    });
    if (built.appendSystemPrompt !== null) {
      sections.push(built.appendSystemPrompt);
    }
    if (workspaceProjectsSection !== '') {
      sections.push(workspaceProjectsSection);
    }
    if (shipRules !== '') {
      sections.push(shipRules);
    }
    if (topModelsSection !== '') {
      sections.push(topModelsSection);
    }
    if (machinesSection !== '') {
      sections.push(machinesSection);
    }
    if (voiceOverlay !== null) {
      sections.push(voiceOverlay);
    }
    const prompt = sections.join('\n\n');
    promptCache.set(cacheKey, { fingerprint, prompt });
    return prompt;
  };
}

export function freezeMemoryPrefix(
  state: SupervisorState,
  threadId: string,
  teamId: string,
  projectId: string | null,
): void {
  if (state.deps.dataDir === undefined && state.deps.skillsDir === undefined) return;
  freezeSessionMemoryPrefix(
    threadId,
    readMemoryPromptEntries(state.deps.dataDir, {
      teamId,
      projectId,
      ...(state.deps.skillsDir !== undefined ? { skillsDir: state.deps.skillsDir } : {}),
    }),
    nowMs(),
    state.deps.db,
  );
}

export function memoryTailForTurn(
  state: SupervisorState,
  managed: ManagedThreadSession,
): { text: string; current: MemoryPromptEntry[] } | null {
  if (state.deps.dataDir === undefined && state.deps.skillsDir === undefined) return null;
  const current = readMemoryPromptEntries(state.deps.dataDir, {
    teamId: managed.teamId,
    projectId: managed.projectId,
    ...(state.deps.skillsDir !== undefined ? { skillsDir: state.deps.skillsDir } : {}),
  });
  const { tailEntries } = resolveSessionMemoryPrompt(
    managed.threadId,
    current,
    nowMs(),
    state.deps.db,
  );
  const text = formatMemoryTail(tailEntries);
  return text === null ? null : { text, current };
}

export function composeTurnPrompt(
  state: SupervisorState,
  managed: ManagedThreadSession,
  promptText: string,
  opts: { handoff: { readonly since: number | null } | null; includeMemoryTail: boolean },
): {
  text: string;
  memoryCurrent: MemoryPromptEntry[] | null;
  topModelsCurrent: TopModelsPromptSnapshot | null;
} {
  let body = promptText;
  if (opts.handoff !== null) {
    state.reanchorTracker.reset(managed.threadId);
    const baseHandoff = buildColdStartHandoff(
      state.deps.db,
      managed.teamId,
      managed.threadId,
      opts.handoff.since,
    );
    const incrementalBlock = formatShadowIncrementalTurns(managed.pendingShadowIncrementalTurns);
    managed.pendingShadowIncrementalTurns = [];
    const combinedHandoff =
      baseHandoff !== null && incrementalBlock !== null
        ? `${baseHandoff}\n\n${incrementalBlock}`
        : (baseHandoff ?? incrementalBlock);
    body = withCoordinatorHandoff(combinedHandoff, promptText);
  }
  const turnBefore = state.reanchorTracker.peekTurn(managed.threadId);
  const turnContextPrefix = state.reanchorTracker.next(managed.threadId, managed.live.runEpoch);
  const parts: string[] = [];
  if (managed.pendingToolsChangedNotice !== null) {
    parts.push(managed.pendingToolsChangedNotice);
    managed.pendingToolsChangedNotice = null;
    writeToolSnapshot(
      toolSnapshotPath(state.deps.streamsDir, managed.sessionId),
      managed.currentToolSnapshot,
    );
  }
  if (turnContextPrefix && (turnBefore > 0 || opts.handoff !== null)) {
    parts.push(turnContextPrefix);
  }
  const memoryTail = opts.includeMemoryTail ? memoryTailForTurn(state, managed) : null;
  if (memoryTail !== null) parts.push(memoryTail.text);
  const currentTopModels = currentTopModelsSnapshot(state.deps.db, managed.teamId);
  const topModelsNotice = formatTopModelsChangedNotice(
    managed.deliveredTopModelsSnapshot,
    currentTopModels,
  );
  if (topModelsNotice !== null) parts.push(topModelsNotice);
  const subdirDeltas = state.subdirAgentsTracker.drainTailDeltas(managed.threadId);
  if (subdirDeltas.length > 0) parts.push(...subdirDeltas);
  if (opts.handoff !== null) {
    managed.lastSettledDecisionAt = nowMs();
  } else {
    const settled = settledWorkerDecisionsBlock(state.deps.db, managed.threadId, {
      sinceMs: managed.lastSettledDecisionAt ?? 0,
    });
    if (settled !== null) {
      parts.push(settled.text);
      managed.lastSettledDecisionAt = settled.latestAt;
    }
  }
  parts.push(body);
  return {
    text: parts.join('\n\n'),
    memoryCurrent: memoryTail?.current ?? null,
    topModelsCurrent: topModelsNotice !== null ? currentTopModels : null,
  };
}
