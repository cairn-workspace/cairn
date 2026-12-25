import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildVoiceModeSystemPromptOverlay,
  MARK_CLOSE,
  MARK_OPEN,
  QUICK_REPLIES_MAX,
  QUICK_REPLY_MAX_CHARS,
  REPLIES_TAIL_CLOSE,
  REPLIES_TAIL_OPEN,
  REPLY_UI_VS_HTML_PROMPT,
  redactSecrets,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { desc, eq } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import { chiefMessage, project } from '../../../db/schema.js';
import { nowMs } from '../../../lib/ids.js';
import { compactionStateBlock } from '../../conversations/compaction-state.js';
import { scanLocalSkills } from '../../integrations/skills.js';
import { formatMachinesRoutingPromptSection } from '../../machines/machine-health.js';
import { memoryScopeRoot, readMemoryDocument } from '../../memory/memory-files.js';
import {
  freezeSessionMemoryPrefix,
  type MemoryPromptEntry,
  resolveSessionMemoryPrompt,
} from '../../memory/memory-prefix-cache.js';
import { COORDINATOR_HELPER_BOUNDARY_NOTE } from '../../oar/hierarchical-workers.js';
import { buildOarAppendSystemPrompt } from '../../oar/oar-control-plane-hooks.js';
import {
  WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../../oar/worker-artifact-check.js';
import { formatTopModelsPromptSection } from '../../providers/top-models.js';
import { buildCoordinatorShipPromptSection } from '../../tasks/task-ship.js';
import type { LiveCoordinatorSession } from '../oar-coordinator-runtime.js';
import { assertCoordinatorStablePrefix } from '../prompt-split.js';
import { formatShadowIncrementalTurns } from '../shadow-compaction.js';
import type {
  AppendSystemPromptLoader,
  CoordinatorTurnInput,
  ManagedThreadSession,
  SupervisorState,
} from './types.js';

export function coordinatorAccountsExhaustedMessage(pool: {
  readonly kind: 'exhausted';
  readonly retryAt: number | null;
  readonly pausedAlternatives: boolean;
}): string {
  const head = pool.pausedAlternatives
    ? 'Coordinator quota exhausted on the active account and the other accounts are paused'
    : 'Coordinator quota exhausted on every account';
  return pool.retryAt === null
    ? head
    : `${head}; next usable at ${new Date(pool.retryAt).toISOString()}`;
}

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
  return null;
}

export function buildHandoffSummaryForThread(db: Db, threadId: string): string | null {
  const rows = db
    .select({
      role: chiefMessage.role,
      content: chiefMessage.content,
    })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .orderBy(desc(chiefMessage.createdAt))
    .limit(12)
    .all()
    .reverse();

  const lines: string[] = [];
  let totalChars = 0;
  for (const row of rows) {
    if (row.role === 'system') continue;
    const text = extractMessageText(row.content);
    if (text === null) continue;
    const redacted = String(redactSecrets(text).value ?? '').trim();
    if (redacted === '') continue;
    const capped = redacted.length > 1200 ? `${redacted.slice(0, 1200)}…` : redacted;
    const entry = `${row.role === 'user' ? 'User' : 'Assistant'}: ${capped}`;
    if (totalChars + entry.length > 10_000) break;
    lines.push(entry);
    totalChars += entry.length;
  }
  if (lines.length === 0) return null;
  return [
    '[Conversation handoff summary — prior turns before runtime session refresh]',
    ...lines,
    '[End handoff summary]',
  ].join('\n');
}

export function buildColdStartHandoff(db: Db, teamId: string, threadId: string): string | null {
  const summary = buildHandoffSummaryForThread(db, threadId);
  const state = compactionStateBlock(db, { teamId, threadId });
  const parts = [
    ...(state !== null ? [`[Coordinator state at handoff]\n${state}`] : []),
    ...(summary !== null ? [summary] : []),
  ];
  return parts.length > 0 ? parts.join('\n\n') : null;
}

export function withHandoff(handoff: string | null, promptText: string): string {
  return handoff === null ? promptText : `${handoff}\n\n[Current message]\n${promptText}`;
}

export function systemPreambleOf(
  live: LiveCoordinatorSession,
  appendSystemPrompt: string | null,
): string | null {
  return appendSystemPrompt !== null && live.harness.droppedOptions.includes('appendSystemPrompt')
    ? appendSystemPrompt
    : null;
}

export function formatTurnPrompt(input: CoordinatorTurnInput): string {
  switch (input.kind) {
    case 'user':
      return input.prompt;
    case 'worker_completion': {
      const checkReminder = input.prompt.includes(WORKER_ARTIFACT_CHECK_HEADER)
        ? ''
        : `\n${WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER}`;
      return `[worker_completion]\n${input.prompt}${checkReminder}\n(If you silently steered the worker and have nothing to report to the user yet, reply with exact \`<noop/>\`.)`;
    }
    case 'ask_user_followup':
      return `[ask_user_followup]\n${input.prompt}`;
    case 'automation_wake':
      return `[automation_wake]\n${input.prompt}\n(If there is nothing actionable to report to the user, reply with exact \`<noop/>\`. When reporting an alert or status, use crisp declarative sentences only—never append trailing offer questions like "需要我…吗？" or "要我…吗？" unless an explicit owner decision is required.)`;
  }
}

export const COORDINATOR_PROTOCOL_PROMPT = [
  '## Cairn Coordinator (Pure Router)',
  'Warm voice. Hellos: 1–2 lines, no dispatch/menus.',
  'Check live state via tools; never claim no visibility.',
  '0 repo reads. Repo/CI: `dispatch_task` in 1 turn (<5s); omit `prompt` on user turns (text/files sent verbatim; optional 1–2 line `briefing` for file paths). Omit machine names on dispatch; no IDs, `verify-mac-*`, `*.local`, `tw-dev` (Mac mini only if asked).',
  'Cite tasks ONLY via `[title](todo:<id>)` from tools—never plain text.',
  'Verify proof (`steer_task` on gaps/in-flight edits; new goals -> `dispatch_task`). Workers run computer/browser/HTML/skills.',
  'User language, 1–3 lines, zero preamble ("好的，我来帮你…"). zh-CN: 执行机/未能加载. Save habits: `memory_write`, templates/skills, linters. Decisions: `ask_user` (never nest HTML/images; workers render inline).',
].join('\n');

export const SUGGESTED_REPLIES_PROMPT = [
  '## Suggested replies',
  `End a substantive answer with one last line: ${REPLIES_TAIL_OPEN}["…","…"]${REPLIES_TAIL_CLOSE}. It holds 1–${QUICK_REPLIES_MAX} messages the user is likely to send next; Cairn takes the line out and shows them as buttons that send the text as is.`,
  'Decide by the answer you just wrote. Add the line whenever it explains, compares, recommends, plans, walks through steps, diagnoses, or reports a result or the state of work.',
  'Write no such line in these cases only: greetings, thanks and acknowledgements; an answer that gives a single fact, number, date, conversion or yes/no in one or two sentences, even when interesting follow-ups exist; a one-line confirmation of a dispatch or a saved note; `<noop/>`; after `ask_user`.',
  `Each one is a whole message in the user's own voice and language, tied to a detail of this answer, different in intent from the others, at most ${QUICK_REPLY_MAX_CHARS} characters, with no placeholder to fill in. Never offer deleting, merging or anything else that cannot be undone.`,
].join('\n');

export const MARKED_SENTENCE_PROMPT = [
  '## Marked sentence',
  `When an answer leaves the user something to decide, or is long and has one conclusion to read first, wrap that one sentence in ${MARK_OPEN}…${MARK_CLOSE}; Cairn draws a marker over it. The decision wins over the conclusion.`,
  'At most one per answer, one whole sentence in a plain paragraph, never in a heading, list, table, quote or code. Short answers, greetings and confirmations have none.',
].join('\n');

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

export function formatToolsChangedNotice(
  previous: readonly string[] | null,
  current: readonly string[],
): string | null {
  if (previous === null) return null;
  const prevSet = new Set(previous);
  const currSet = new Set(current);
  const added = current.filter((name) => !prevSet.has(name));
  const removed = previous.filter((name) => !currSet.has(name));
  if (added.length === 0 && removed.length === 0) return null;
  const changes: string[] = [];
  if (added.length > 0) {
    const head = added.slice(0, 12).join(', ');
    changes.push(`Newly available (${added.length}): ${head}${added.length > 12 ? ', ...' : ''}`);
  }
  if (removed.length > 0) {
    const head = removed.slice(0, 12).join(', ');
    changes.push(`Removed (${removed.length}): ${head}${removed.length > 12 ? ', ...' : ''}`);
  }
  return `[Tools updated] ${changes.join('; ')}. Rely on current tool definitions rather than earlier turns about missing capabilities.`;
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
    if (skills.length === 0) return '';
    const lines = skills.map((sk) => {
      const summary = summarizeSkillDescription(sk.description);
      return summary !== ''
        ? `- \`skill://${sk.id}/SKILL.md\`: ${summary}`
        : `- \`skill://${sk.id}/SKILL.md\``;
    });
    return [
      'When a request matches a team skill below, read its `SKILL.md` via `read_mcp_resource` (`server: "cairn"`) and follow its instructions:',
      ...lines,
    ].join('\n');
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
  if (tailEntries.length === 0) return null;
  return [
    '[Memory update — these entries changed after this session opened; the session-start copy in memory is stale, so use this version]',
    ...tailEntries.map((entry) =>
      entry.content === ''
        ? `## ${entry.title}\n(now empty or deleted — drop the session-start copy of this entry)`
        : `## ${entry.title}\n${entry.content}`,
    ),
    '[End memory update]',
  ].join('\n');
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
  return ({ teamId, projectId, voiceMode, voiceLanguage }) => {
    assertCoordinatorStablePrefix(COORDINATOR_PROTOCOL_PROMPT);
    const voiceOverlay = buildVoiceModeSystemPromptOverlay({
      active: voiceMode === true,
      preferredLanguage: voiceLanguage,
    });
    const cacheKey = `${teamId}\0${projectId ?? ''}\0${voiceOverlay !== null ? (voiceLanguage ?? 'voice') : ''}`;
    const teamMemFp = memoryFileStatFingerprint(dataDir, { teamId, projectId: null });
    const projMemFp =
      projectId !== null ? memoryFileStatFingerprint(dataDir, { teamId, projectId }) : 'none';
    const skillsCatalog = formatTeamSkillsCatalog(skillsDir);
    const projDbFp = projectRowFingerprint(db, projectId);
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
      shipRules,
      topModelsSection,
      machinesSection,
    ].join('\0');
    const cached = promptCache.get(cacheKey);
    if (cached !== undefined && cached.fingerprint === fingerprint) {
      return cached.prompt;
    }

    const sections: string[] = [COORDINATOR_PROTOCOL_PROMPT, COORDINATOR_HELPER_BOUNDARY_NOTE];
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
    if (shipRules !== '') {
      sections.push(shipRules);
    }
    if (topModelsSection !== '') {
      sections.push(topModelsSection);
    }
    if (machinesSection !== '') {
      sections.push(machinesSection);
    }
    sections.push(REPLY_UI_VS_HTML_PROMPT);
    sections.push(MARKED_SENTENCE_PROMPT, SUGGESTED_REPLIES_PROMPT);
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
  opts: { isHandoff: boolean; includeMemoryTail: boolean },
): { text: string; memoryCurrent: MemoryPromptEntry[] | null } {
  let body = promptText;
  if (opts.isHandoff) {
    state.reanchorTracker.reset(managed.threadId);
    const baseHandoff = buildColdStartHandoff(state.deps.db, managed.teamId, managed.threadId);
    const incrementalBlock = formatShadowIncrementalTurns(managed.pendingShadowIncrementalTurns);
    managed.pendingShadowIncrementalTurns = [];
    const combinedHandoff =
      baseHandoff !== null && incrementalBlock !== null
        ? `${baseHandoff}\n\n${incrementalBlock}`
        : (baseHandoff ?? incrementalBlock);
    body = withHandoff(combinedHandoff, promptText);
  }
  const turnBefore = state.reanchorTracker.peekTurn(managed.threadId);
  const turnContextPrefix = state.reanchorTracker.next(managed.threadId, managed.live.runEpoch);
  const parts: string[] = [];
  if (managed.pendingSystemPreamble !== null) {
    parts.push(managed.pendingSystemPreamble);
    managed.pendingSystemPreamble = null;
  }
  if (managed.pendingToolsChangedNotice !== null) {
    parts.push(managed.pendingToolsChangedNotice);
    managed.pendingToolsChangedNotice = null;
    writeToolSnapshot(
      toolSnapshotPath(state.deps.streamsDir, managed.sessionId),
      managed.currentToolSnapshot,
    );
  }
  if (turnContextPrefix && (turnBefore > 0 || opts.isHandoff)) {
    parts.push(turnContextPrefix);
  }
  const memoryTail = opts.includeMemoryTail ? memoryTailForTurn(state, managed) : null;
  if (memoryTail !== null) parts.push(memoryTail.text);
  const subdirDeltas = state.subdirAgentsTracker.drainTailDeltas(managed.threadId);
  if (subdirDeltas.length > 0) parts.push(...subdirDeltas);
  parts.push(body);
  return { text: parts.join('\n\n'), memoryCurrent: memoryTail?.current ?? null };
}
