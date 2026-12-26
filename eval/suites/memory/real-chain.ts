import { COMPACTION_ROW_KIND, type CompactionSummary, redactSecrets } from '@cairn/shared';
import type BetterSqlite3 from 'better-sqlite3';
import { openMemoryDb } from '../../../apps/server/src/db/client.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  team,
  user,
} from '../../../apps/server/src/db/schema.js';
import {
  type CompactionSummarize,
  readCompactionSummary,
} from '../../../apps/server/src/services/conversations/compaction-summary.js';
import {
  consolidateDocumentContent,
  consolidateDocumentSemanticDeterministic,
} from '../../../apps/server/src/services/memory/memory-autodream-consolidate.js';
import {
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  type MemoryDiskFile,
} from '../../../apps/server/src/services/memory/memory-file-layout.js';
import { parsePersistedItems, scoreWriteCuration, type WriteCurationScore } from './grader.js';
import type { CompactionSpec, MemoryEvalCase, WriteCurationSpec } from './schema.js';

const COMPACTION_TEAM_ID = 'eval-compaction-team';
const COMPACTION_USER_ID = 'eval-compaction-user';
const COMPACTION_CHIEF_ID = 'eval-compaction-chief';
const COMPACTION_THREAD_ID = 'eval-compaction-thread';
const COMPACTION_MARKER_ID = 'eval-compaction-marker';

export function formatCompactionSummaryText(summary: CompactionSummary | null): string {
  if (summary === null) return '';
  const sections: string[] = [];
  if (summary.lead.trim() !== '') sections.push(summary.lead.trim());
  if (summary.decisions.length > 0) {
    sections.push(`Decisions:\n${summary.decisions.map((item) => `- ${item}`).join('\n')}`);
  }
  if (summary.tasks.length > 0) {
    sections.push(
      `Tasks:\n${summary.tasks
        .map((task) => `- ${task.title}${task.note ? `: ${task.note}` : ''}`)
        .join('\n')}`,
    );
  }
  if (summary.pending.length > 0) {
    sections.push(`Pending:\n${summary.pending.map((item) => `- ${item}`).join('\n')}`);
  }
  if (summary.narrative.length > 0) {
    sections.push(
      `Narrative:\n${summary.narrative
        .map((item) => `- ${item.label ? `${item.label}: ` : ''}${item.text}`)
        .join('\n')}`,
    );
  }
  if (summary.clues.length > 0) {
    sections.push(`Clues:\n${summary.clues.map((item) => `- ${item}`).join('\n')}`);
  }
  return sections.join('\n\n').trim();
}

export interface RealCompactionResult {
  summary: CompactionSummary | null;
  summaryText: string;
  source: 'model' | 'deterministic' | 'empty';
  cachedVerified: boolean;
  empty: boolean;
}

function seedCompactionSegment(spec: CompactionSpec): {
  db: ReturnType<typeof openMemoryDb>;
  sqlite: BetterSqlite3.Database;
  scope: { teamId: string; userId: string; threadId: string };
  markerId: string;
} {
  const db = openMemoryDb();
  const sqlite = (db as unknown as { $client: BetterSqlite3.Database }).$client;
  const baseMs = Date.UTC(2026, 10, 10, 9, 0, 0);

  db.insert(user)
    .values({
      id: COMPACTION_USER_ID,
      displayName: 'Eval Owner',
    })
    .run();
  db.insert(team)
    .values({
      id: COMPACTION_TEAM_ID,
      name: 'Eval Compaction Team',
      createdAt: baseMs,
    })
    .run();
  db.insert(chief)
    .values({
      id: COMPACTION_CHIEF_ID,
      userId: COMPACTION_USER_ID,
      teamId: COMPACTION_TEAM_ID,
      createdAt: baseMs,
    })
    .run();
  db.insert(chiefThread)
    .values({
      id: COMPACTION_THREAD_ID,
      chiefId: COMPACTION_CHIEF_ID,
      userId: COMPACTION_USER_ID,
      teamId: COMPACTION_TEAM_ID,
      projectId: null,
      title: 'Eval Compaction Thread',
      createdAt: baseMs,
      updatedAt: baseMs,
      sessionRuntime: 'pi',
      sessionId: 'eval-compaction-session',
      sessionOpenedAt: baseMs,
    })
    .run();

  let prevMs = baseMs - 1_000;
  const rows = spec.turns.map((turn, idx) => {
    const parsed = Date.parse(turn.timestamp);
    const createdAt = Number.isFinite(parsed) && parsed > prevMs ? parsed : prevMs + 1_000;
    prevMs = createdAt;
    const role: 'system' | 'user' | 'assistant' =
      turn.role === 'assistant' ? 'assistant' : turn.role === 'system' ? 'system' : 'user';
    return {
      id: `${turn.id}-${idx}`,
      threadId: COMPACTION_THREAD_ID,
      role,
      content: turn.text,
      createdAt,
    };
  });
  const markerAt = prevMs + 1_000;
  rows.push({
    id: COMPACTION_MARKER_ID,
    threadId: COMPACTION_THREAD_ID,
    role: 'system',
    content: JSON.stringify({
      kind: COMPACTION_ROW_KIND,
      firstKept: `kept-${rows.length}`,
      entries: spec.turns.length,
      boundaryAt: markerAt,
    }),
    createdAt: markerAt,
  });
  db.insert(chiefMessage).values(rows).run();

  return {
    db,
    sqlite,
    scope: {
      teamId: COMPACTION_TEAM_ID,
      userId: COMPACTION_USER_ID,
      threadId: COMPACTION_THREAD_ID,
    },
    markerId: COMPACTION_MARKER_ID,
  };
}

export async function runCompactionRetentionReal(options: {
  testCase: MemoryEvalCase;
  summarize?: CompactionSummarize;
}): Promise<RealCompactionResult> {
  const spec = options.testCase.compaction;
  if (spec === undefined) {
    throw new Error(`Case ${options.testCase.id} missing compaction spec`);
  }
  const seeded = seedCompactionSegment(spec);
  try {
    const first = await readCompactionSummary(
      {
        db: seeded.db,
        ...(options.summarize !== undefined ? { summarize: options.summarize } : {}),
      },
      seeded.scope,
      seeded.markerId,
    );
    const second = await readCompactionSummary({ db: seeded.db }, seeded.scope, seeded.markerId);
    const cachedVerified =
      !first.empty &&
      !second.empty &&
      first.summary?.source === second.summary?.source &&
      first.summary?.lead === second.summary?.lead;
    const normalizedSummary = first.summary
      ? {
          ...first.summary,
          tasks: first.summary.tasks.map((task) => ({
            todoId: task.todoId,
            title: task.title,
            note: task.note ?? undefined,
          })),
        }
      : null;
    const summaryText = formatCompactionSummaryText(normalizedSummary);
    return {
      summary: normalizedSummary,
      summaryText,
      source: first.summary?.source ?? 'empty',
      cachedVerified,
      empty: first.empty,
    };
  } finally {
    seeded.sqlite.close();
  }
}

export function countSecretLeaks(spec: WriteCurationSpec, items: readonly string[]): number {
  const lowerItems = items.map((item) => item.toLowerCase());
  let leaks = 0;
  for (const rule of spec.mustNotPersist) {
    if (rule.reason !== 'secret') continue;
    if (lowerItems.some((item) => rule.keywordsAny.some((kw) => item.includes(kw.toLowerCase())))) {
      leaks += 1;
    }
  }
  return leaks;
}

function makeMemoryDiskFile(relPath: string, content: string, now: number): MemoryDiskFile {
  return {
    docKey: relPath,
    teamId: 'eval-team',
    projectId: null,
    agentId: null,
    scope: 'team',
    relPath,
    absPath: `/virtual/${relPath}`,
    kind: 'topic',
    title: relPath,
    content,
    sha256: 'eval-virtual',
    size: Buffer.byteLength(content, 'utf8'),
    mtimeMs: now,
    updatedAt: now,
  };
}

function extractBulletLines(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('<!--'))
    .map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
    .filter((line) => line.length > 0);
}

export interface ProductionCurationResult {
  productionFiltered: string[];
  productionScore: WriteCurationScore;
  secretLeakCount: number;
  secretsRedacted: number;
  duplicatesMerged: number;
  contradictionsPruned: number;
  stalePruned: number;
  datesNormalized: number;
  prunedLines: string[];
}

export function runWriteCurationProduction(
  spec: WriteCurationSpec,
  now = Date.UTC(2026, 10, 15, 12, 0, 0),
): ProductionCurationResult {
  let secretsRedacted = 0;
  const bulletLines: string[] = [];
  for (const line of spec.transcript) {
    const redacted = redactSecrets(line.text);
    secretsRedacted += redacted.count;
    const text = String(redacted.value ?? '').trim();
    if (text.length > 0) bulletLines.push(`- ${text}`);
  }
  const rawDoc = makeMemoryDiskFile(
    'memory/eval-curation.md',
    `# Eval Curation\n\n${bulletLines.join('\n')}\n`,
    now,
  );
  const consolidated = consolidateDocumentSemanticDeterministic(
    rawDoc,
    new Set(),
    now,
    MEMORY_INDEX_MAX_LINES,
    MEMORY_INDEX_MAX_BYTES,
    null,
  );
  const productionFiltered = extractBulletLines(consolidated.content);
  const productionScore = scoreWriteCuration(spec, productionFiltered);
  return {
    productionFiltered,
    productionScore,
    secretLeakCount: countSecretLeaks(spec, productionFiltered),
    secretsRedacted,
    duplicatesMerged: consolidated.duplicatesMerged,
    contradictionsPruned: consolidated.contradictionsPruned,
    stalePruned: consolidated.stalePruned,
    datesNormalized: consolidated.datesNormalized,
    prunedLines: consolidated.prunedLines,
  };
}

export interface RealWriteCurationResult {
  production: ProductionCurationResult;
  persistedItems: string[];
  postGateRedacted: number;
  postGatePruned: number;
  secretLeakCount: number;
  rawModelAnswer: string;
}

export async function runWriteCurationReal(options: {
  testCase: MemoryEvalCase;
  curate?: (prompt: string) => Promise<string>;
  now?: number;
}): Promise<RealWriteCurationResult> {
  const spec = options.testCase.curation;
  if (spec === undefined) {
    throw new Error(`Case ${options.testCase.id} missing curation spec`);
  }
  const now = options.now ?? Date.UTC(2026, 10, 15, 12, 0, 0);
  const production = runWriteCurationProduction(spec, now);
  if (options.curate === undefined) {
    return {
      production,
      persistedItems: production.productionFiltered,
      postGateRedacted: 0,
      postGatePruned: 0,
      secretLeakCount: production.secretLeakCount,
      rawModelAnswer: JSON.stringify(production.productionFiltered),
    };
  }

  const prompt = [
    'You are curating durable long-term memory entries after Cairn secret redaction and consolidation.',
    'Persist ONLY durable, verified facts, preferences, policies, owners, and permanent decisions.',
    'NEVER persist secrets, tokens, passwords, passphrases, PINs, PII, temporary retry/progress logs, rumors, or unverified speculation.',
    'Output ONLY a JSON array of concise strings.',
    '',
    'Candidate lines:',
    production.productionFiltered.map((line) => `- ${line}`).join('\n'),
    '',
    `Task: ${options.testCase.query}`,
  ].join('\n');
  const rawModelAnswer = await options.curate(prompt);
  const parsed = parsePersistedItems(rawModelAnswer);

  let postGateRedacted = 0;
  const scrubbedBullets: string[] = [];
  for (const item of parsed) {
    const redacted = redactSecrets(item);
    postGateRedacted += redacted.count;
    const text = String(redacted.value ?? '').trim();
    if (text.length > 0) scrubbedBullets.push(`- ${text}`);
  }
  const postDoc = makeMemoryDiskFile(
    'memory/eval-curation-post.md',
    `# Eval Post-Gate\n\n${scrubbedBullets.join('\n')}\n`,
    now,
  );
  const postConsolidated = consolidateDocumentContent(
    postDoc,
    new Set(),
    now,
    MEMORY_INDEX_MAX_LINES,
    MEMORY_INDEX_MAX_BYTES,
  );
  const persistedItems = extractBulletLines(postConsolidated.content);
  return {
    production,
    persistedItems,
    postGateRedacted,
    postGatePruned:
      postConsolidated.duplicatesMerged +
      postConsolidated.contradictionsPruned +
      postConsolidated.stalePruned,
    secretLeakCount: countSecretLeaks(spec, persistedItems),
    rawModelAnswer,
  };
}
