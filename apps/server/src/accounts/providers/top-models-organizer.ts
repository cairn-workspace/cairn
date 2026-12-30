import {
  type MachineAccountEntry,
  modelSourceVendor,
  quotaWindowMetersModel,
  ROLE_NOTE_MAX,
  type SecretBox,
  type TopModel,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { project, provider } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { readMemoryDocument } from '../../memory/memory-files.js';
import { runCoordinatorOneShot } from '../../services/coordinator/coordinator-oneshot.js';
import {
  canonicalPositioningModelId,
  computeOrganizeInputFingerprint,
  type ModelPositioningFact,
  type OrganizerCandidateModel,
  type OrganizerQuotaHealth,
  positioningModelKey,
  promoteCurrentGenPrimary,
  resolveCandidatePositioningFacts,
  type WebFactSearchFn,
} from './model-positioning.js';
import { listActiveTeamMachines } from './providers.js';
import {
  listLiveModelCatalog,
  readTopModels,
  readTopModelsSettings,
  recordTopModelsOrganizeMeta,
  writeTopModels,
} from './top-models.js';

export type { OrganizerQuotaHealth };

export interface OrganizeTopModelsDeps {
  db: Db;
  box?: SecretBox;
  dataDir?: string;
  logger?: Logger;
  now?: () => number;
  oarOneShot?: Parameters<typeof runCoordinatorOneShot>[0]['oarOneShot'];
  webSearch?: WebFactSearchFn;
}

export interface OrganizeTopModelsInput {
  teamId: string;
  locale?: string;
  skipIfUnchanged?: boolean;
}

export type OrganizeTopModelsResult =
  | {
      ok: true;
      models: TopModel[];
      updatedAt: number | null;
      previousModels: TopModel[];
      unverifiedCount: number;
      cacheHits: number;
      webLookups: number;
      skippedUnchanged?: boolean;
    }
  | {
      ok: false;
      status: 400 | 422 | 429 | 503;
      code: string;
      error: string;
    };

const MAX_ORGANIZED_MODELS = 5;
const MEMORY_EXCERPT_MAX_CHARS = 1200;
const MAX_PROJECT_NAMES = 8;
const LOW_QUOTA_USED_PERCENT = 85;
const MANUAL_NOTE_MAX_ZH = 36;
const MANUAL_NOTE_MAX_EN = 80;

function accountQuotaHealth(
  vendor: Parameters<typeof quotaWindowMetersModel>[0],
  account: MachineAccountEntry,
  modelId: string,
  now: number,
): OrganizerQuotaHealth {
  if (account.paused || account.state !== 'signed-in') return 'unknown';
  const windows = account.usage?.windows ?? [];
  let sawWindow = false;
  let sawLow = false;
  for (const w of windows) {
    if (!quotaWindowMetersModel(vendor, w, modelId)) continue;
    if (w.resetsAt !== undefined) {
      const resetMs = Date.parse(w.resetsAt);
      if (Number.isFinite(resetMs) && resetMs <= now) continue;
    }
    sawWindow = true;
    if (w.usedPercent >= LOW_QUOTA_USED_PERCENT) sawLow = true;
  }
  if (!sawWindow) return 'unknown';
  return sawLow ? 'low' : 'healthy';
}

function modelQuotaHealthOnMachines(
  machines: ReturnType<typeof listActiveTeamMachines>,
  providerId: string,
  runtime: string,
  modelId: string,
  now: number,
  machineId?: string,
): OrganizerQuotaHealth {
  const vendor = modelSourceVendor({ provider: providerId, runtime });
  if (vendor === null) return 'unknown';
  const scoped = machineId !== undefined ? machines.filter((m) => m.id === machineId) : machines;
  let sawLow = false;
  for (const m of scoped) {
    const slot = m.capabilities?.accounts?.[vendor];
    if (!slot) continue;
    for (const acc of slot.accounts) {
      const status = accountQuotaHealth(vendor, acc, modelId, now);
      if (status === 'healthy') return 'healthy';
      if (status === 'low') sawLow = true;
    }
  }
  return sawLow ? 'low' : 'unknown';
}

export function collectOrganizeCandidates(
  deps: Pick<OrganizeTopModelsDeps, 'db'>,
  teamId: string,
  now: number,
): OrganizerCandidateModel[] {
  const catalog = listLiveModelCatalog(deps.db, teamId, { runnableOnly: true });
  const machines = listActiveTeamMachines(deps.db, teamId);
  const providerRows = deps.db
    .select({ providerId: provider.providerId, models: provider.models })
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .all();
  const providerModelMeta = new Map<string, (typeof providerRows)[number]['models'][number]>();
  for (const row of providerRows) {
    for (const m of row.models ?? []) {
      providerModelMeta.set(positioningModelKey(row.providerId, m.id), m);
    }
  }

  const byKey = new Map<string, OrganizerCandidateModel>();
  for (const src of catalog.sources) {
    const providerLabel = src.providerLabel ?? src.provider;
    for (const m of src.models) {
      const key = positioningModelKey(src.provider, m.id);
      const quotaHealth = modelQuotaHealthOnMachines(
        machines,
        src.provider,
        src.runtime,
        m.id,
        now,
        src.machineId,
      );
      const provMeta = providerModelMeta.get(key);
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          provider: src.provider,
          modelId: m.id,
          label: m.name || m.id,
          providerLabel,
          quotaHealth,
          ...(m.default === true ? { vendorDefault: true as const } : {}),
          ...(m.description !== undefined ? { runtimeDescription: m.description } : {}),
          ...(m.free === true ? { free: true as const } : {}),
          ...(m.thinkingLevels !== undefined ? { thinkingLevels: m.thinkingLevels } : {}),
          ...(m.supportsFastMode === true ? { supportsFastMode: true as const } : {}),
          ...(provMeta?.cost !== undefined ? { providerCost: provMeta.cost } : {}),
          ...(provMeta?.contextWindow !== undefined
            ? { providerContextWindow: provMeta.contextWindow }
            : {}),
          ...(provMeta?.maxTokens !== undefined ? { providerMaxTokens: provMeta.maxTokens } : {}),
          ...(provMeta?.input !== undefined ? { providerInput: provMeta.input } : {}),
        });
      } else {
        if (existing.quotaHealth !== 'healthy' && quotaHealth === 'healthy') {
          existing.quotaHealth = 'healthy';
        }
        if (m.default === true) existing.vendorDefault = true;
        if (!existing.runtimeDescription && m.description) {
          existing.runtimeDescription = m.description;
        }
        if (m.free === true) existing.free = true;
        if (m.supportsFastMode === true) existing.supportsFastMode = true;
      }
    }
  }
  return [...byKey.values()];
}

function readTeamBackground(
  deps: Pick<OrganizeTopModelsDeps, 'db' | 'dataDir'>,
  teamId: string,
): {
  memoryExcerpt: string;
  projectNames: string[];
} {
  let memoryExcerpt = '';
  if (deps.dataDir) {
    try {
      const doc = readMemoryDocument(
        deps.dataDir,
        { teamId, projectId: null },
        WORKSPACE_MARKERS.memoryIndex,
      );
      const raw = doc?.content?.trim() ?? '';
      if (raw !== '') {
        memoryExcerpt = Array.from(raw).slice(0, MEMORY_EXCERPT_MAX_CHARS).join('');
      }
    } catch {
      memoryExcerpt = '';
    }
  }
  const projectNames = deps.db
    .select({ name: project.name })
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .limit(MAX_PROJECT_NAMES)
    .all()
    .map((p) => p.name.trim())
    .filter((n) => n !== '');
  return { memoryExcerpt, projectNames };
}

function targetLanguageName(locale: string): { isZh: boolean; name: string } {
  const norm = locale.trim().toLowerCase();
  if (norm.startsWith('zh')) {
    return { isZh: true, name: 'Simplified Chinese (zh-CN)' };
  }
  return { isZh: false, name: locale.trim() || 'English' };
}

function formatCandidateFactLine(c: OrganizerCandidateModel, fact: ModelPositioningFact): string {
  const parts = [
    `provider="${c.provider}"`,
    `modelId="${c.modelId}"`,
    `name="${c.label}"`,
    `source="${c.providerLabel}"`,
    `quota="${c.quotaHealth}"`,
    `factSource="${fact.source}"`,
    `verified="${fact.verified}"`,
  ];
  if (fact.vendorDefault) parts.push('vendorDefault="true"');
  if (fact.free) parts.push('free="true"');
  if (fact.deprecated) parts.push('deprecated="true"');
  if (fact.olderGeneration) {
    parts.push(`olderGeneration="true"`);
    if (fact.newerSiblingId) parts.push(`newerSibling="${fact.newerSiblingId}"`);
  }
  if (fact.contextWindow !== null) parts.push(`contextWindow="${fact.contextWindow}"`);
  if (fact.maxTokens !== null) parts.push(`maxTokens="${fact.maxTokens}"`);
  if (fact.reasoning !== null) parts.push(`reasoning="${fact.reasoning}"`);
  if (fact.input !== null && fact.input.length > 0) parts.push(`input="${fact.input.join(',')}"`);
  if (fact.cost !== null) {
    parts.push(`costPerM="in:${fact.cost.input}/out:${fact.cost.output}"`);
  }
  if (fact.runtimeDescription) parts.push(`runtimeDesc="${fact.runtimeDescription}"`);
  if (fact.webSummary) parts.push(`webSummary="${fact.webSummary}"`);
  return `- ${parts.join(', ')}`;
}

function buildOrganizePrompt(input: {
  candidates: OrganizerCandidateModel[];
  facts: ReadonlyMap<string, ModelPositioningFact>;
  previousModels: TopModel[];
  memoryExcerpt: string;
  projectNames: string[];
  locale: string;
}): string {
  const lang = targetLanguageName(input.locale);
  const noteCap = lang.isZh ? '36 characters' : '80 characters';
  const candidateLines = input.candidates.map((c) => {
    const fact = input.facts.get(positioningModelKey(c.provider, c.modelId));
    return fact
      ? formatCandidateFactLine(c, fact)
      : `- provider="${c.provider}", modelId="${c.modelId}", name="${c.label}", source="${c.providerLabel}", quota="${c.quotaHealth}", factSource="unknown", verified="false"`;
  });
  const manualEntries = input.previousModels.filter(
    (m) => m.roleNoteSource === 'manual' && m.roleNote != null && m.roleNote.trim() !== '',
  );
  const manualLines = manualEntries.map(
    (m) => `- ${m.provider}/${m.modelId}: "${m.roleNote?.trim()}" (locked manual note)`,
  );
  const backgroundLines: string[] = [];
  if (input.memoryExcerpt !== '') {
    backgroundLines.push(`Team memory excerpt:\n${input.memoryExcerpt}`);
  }
  if (input.projectNames.length > 0) {
    backgroundLines.push(`Active workspaces/projects: ${input.projectNames.join(', ')}`);
  }
  if (backgroundLines.length === 0) {
    backgroundLines.push(
      'No specific background recorded yet. Cover general everyday work across writing/editing, research/summarization, analysis/planning, communication, and technical tasks — do NOT assume the user only writes code.',
    );
  }
  return [
    'Select a compact, complementary team of favorite models from the user’s currently available subscriptions so the Coordinator can automatically pick the best model for each task.',
    '',
    'Strict evidence rules (DO NOT guess):',
    '- Pick 3 to 5 distinct models (or all available if fewer than 3). Order them so #1 is the best current-generation all-round everyday default.',
    '- Strictly choose ONLY from the Available models list below using exact `provider` and `modelId` values. Do not invent models.',
    '- NEVER place a model with `deprecated="true"`, `olderGeneration="true"`, or `verified="false"` in slot #1 when any verified current-generation model is available.',
    '- Prefer `vendorDefault="true"` and current-generation verified models with `quota="healthy"` or `quota="unknown"` for primary slots.',
    '- Ground every `roleNote` strictly in the verified metadata fields supplied (`vendorDefault`, `runtimeDesc`, `contextWindow`, `reasoning`, `input`, `costPerM`, `free`, `webSummary`).',
    '- If a model has `verified="false"` (`factSource="unknown"`), DO NOT guess or fabricate its strengths. Either skip it in favor of verified models, or if needed to reach available coverage, write only a neutral factual note stating its source/role is unverified.',
    '- Do NOT assume the user is only a programmer. Tailor picks and notes to the real user background below (or broad everyday work if none is given).',
    `- Write each \`roleNote\` as one short plain-language sentence in ${lang.name} (<= ${noteCap}, no quotes, no markdown) telling the Coordinator when to choose that model.`,
    '- Existing manual-locked notes will be preserved verbatim by the server; keep those models if they still fit well.',
    '',
    'User background:',
    ...backgroundLines,
    '',
    ...(manualLines.length > 0 ? ['Existing locked manual notes:', ...manualLines, ''] : []),
    'Available models (with verified positioning facts):',
    ...candidateLines,
    '',
    'Respond with ONLY valid JSON in this exact shape:',
    '{"models":[{"provider":"...","modelId":"...","roleNote":"..."}]}',
  ].join('\n');
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function cleanRoleNote(raw: unknown, isZh: boolean): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
    .trim();
  if (cleaned === '') return null;
  const cap = Math.min(ROLE_NOTE_MAX, isZh ? MANUAL_NOTE_MAX_ZH : MANUAL_NOTE_MAX_EN);
  return Array.from(cleaned).slice(0, cap).join('');
}

export function computeTeamOrganizeContext(
  deps: Pick<OrganizeTopModelsDeps, 'db' | 'dataDir' | 'logger'>,
  teamId: string,
  locale: string,
  now: number,
) {
  const candidates = collectOrganizeCandidates(deps, teamId, now);
  const previousModels = readTopModels(deps.db, teamId, deps.logger).models ?? [];
  const { memoryExcerpt, projectNames } = readTeamBackground(deps, teamId);
  const manualNotes = previousModels.flatMap((m) =>
    m.roleNoteSource === 'manual' && m.roleNote != null && m.roleNote.trim() !== ''
      ? [{ provider: m.provider, modelId: m.modelId, roleNote: m.roleNote.trim() }]
      : [],
  );
  const fingerprint = computeOrganizeInputFingerprint({
    candidates,
    manualNotes,
    memoryExcerpt,
    projectNames,
    locale,
  });
  return { candidates, previousModels, memoryExcerpt, projectNames, fingerprint };
}

export async function organizeTeamTopModels(
  deps: OrganizeTopModelsDeps,
  input: OrganizeTopModelsInput,
): Promise<OrganizeTopModelsResult> {
  const now = deps.now ? deps.now() : nowMs();
  const locale = input.locale?.trim() || 'zh-CN';
  const { isZh } = targetLanguageName(locale);
  const ctx = computeTeamOrganizeContext(deps, input.teamId, locale, now);
  if (ctx.candidates.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'no_available_models',
      error: 'No runnable models are available in your connected subscriptions.',
    };
  }

  if (input.skipIfUnchanged === true) {
    const settings = readTopModelsSettings(deps.db, input.teamId);
    if (settings.lastInputFingerprint === ctx.fingerprint) {
      return {
        ok: true,
        models: ctx.previousModels,
        updatedAt: readTopModels(deps.db, input.teamId, deps.logger).updatedAt,
        previousModels: ctx.previousModels,
        unverifiedCount: 0,
        cacheHits: 0,
        webLookups: 0,
        skippedUnchanged: true,
      };
    }
  }

  const positioning = await resolveCandidatePositioningFacts(
    {
      db: deps.db,
      ...(deps.box !== undefined ? { box: deps.box } : {}),
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      ...(deps.webSearch !== undefined ? { webSearch: deps.webSearch } : {}),
    },
    input.teamId,
    ctx.candidates,
    now,
  );

  const prompt = buildOrganizePrompt({
    candidates: ctx.candidates,
    facts: positioning.facts,
    previousModels: ctx.previousModels,
    memoryExcerpt: ctx.memoryExcerpt,
    projectNames: ctx.projectNames,
    locale,
  });

  const oneShot = await runCoordinatorOneShot(
    {
      db: deps.db,
      ...(deps.box !== undefined ? { box: deps.box } : {}),
      ...(deps.oarOneShot !== undefined ? { oarOneShot: deps.oarOneShot } : {}),
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    },
    {
      teamId: input.teamId,
      purpose: 'organize-top-models',
      prompt,
      timeoutMs: 60_000,
      reasoning: 'low',
    },
  );
  if (!oneShot.ok) {
    return {
      ok: false,
      status: oneShot.reason === 'quota_exhausted' ? 429 : 503,
      code: oneShot.reason,
      error: oneShot.error,
    };
  }

  const parsed = extractJsonObject(oneShot.text);
  const rawModels =
    typeof parsed === 'object' &&
    parsed !== null &&
    Array.isArray((parsed as { models?: unknown }).models)
      ? (parsed as { models: unknown[] }).models
      : null;
  if (rawModels === null) {
    return {
      ok: false,
      status: 422,
      code: 'invalid_ai_output',
      error: 'AI returned an unreadable response; your existing favorites were kept unchanged.',
    };
  }

  // Re-read the latest favorites right before writing so manual edits made during the async run survive.
  const latestBeforeWrite = readTopModels(deps.db, input.teamId, deps.logger).models ?? [];
  const candidateByKey = new Map(
    ctx.candidates.map((c) => [positioningModelKey(c.provider, c.modelId), c]),
  );
  const quotaByKey = new Map(
    ctx.candidates.map((c) => [positioningModelKey(c.provider, c.modelId), c.quotaHealth]),
  );
  const latestByKey = new Map(
    latestBeforeWrite.map((m) => [positioningModelKey(m.provider, m.modelId), m]),
  );
  const seen = new Set<string>();
  const draftModels: TopModel[] = [];

  for (const item of rawModels) {
    if (draftModels.length >= MAX_ORGANIZED_MODELS) break;
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as { provider?: unknown; modelId?: unknown; roleNote?: unknown };
    if (typeof rec.provider !== 'string' || typeof rec.modelId !== 'string') continue;
    const key = positioningModelKey(rec.provider.trim(), rec.modelId.trim());
    const valid = candidateByKey.get(key);
    if (!valid || seen.has(key)) continue;
    seen.add(key);

    const prev = latestByKey.get(key);
    const hasLockedManual =
      prev?.roleNoteSource === 'manual' && prev.roleNote != null && prev.roleNote.trim() !== '';
    const aiNote = cleanRoleNote(rec.roleNote, isZh);

    const entry: TopModel = {
      provider: valid.provider,
      modelId: valid.modelId,
      thinkingLevel: prev?.thinkingLevel ?? null,
      ...(prev?.serviceTier !== undefined ? { serviceTier: prev.serviceTier } : {}),
    };
    if (hasLockedManual && prev?.roleNote != null) {
      entry.roleNote = prev.roleNote;
      entry.roleNoteSource = 'manual';
    } else if (aiNote !== null) {
      entry.roleNote = aiNote;
      entry.roleNoteSource = 'auto';
    }
    draftModels.push(entry);
  }

  // Keep manually annotated models added/edited during the async run even if AI omitted them.
  for (const prev of latestBeforeWrite) {
    const key = positioningModelKey(prev.provider, prev.modelId);
    if (seen.has(key)) continue;
    const hasLockedManual =
      prev.roleNoteSource === 'manual' && prev.roleNote != null && prev.roleNote.trim() !== '';
    if (!hasLockedManual) continue;
    if (draftModels.length >= MAX_ORGANIZED_MODELS) break;
    if (!candidateByKey.has(key)) continue;
    seen.add(key);
    draftModels.push({
      provider: prev.provider,
      modelId: prev.modelId,
      thinkingLevel: prev.thinkingLevel ?? null,
      ...(prev.serviceTier !== undefined ? { serviceTier: prev.serviceTier } : {}),
      roleNote: prev.roleNote,
      roleNoteSource: 'manual',
    });
  }

  if (draftModels.length === 0) {
    return {
      ok: false,
      status: 422,
      code: 'invalid_ai_output',
      error:
        'AI did not pick any usable models from your current subscriptions; your existing favorites were kept unchanged.',
    };
  }

  const nextModels = promoteCurrentGenPrimary(draftModels, positioning.facts, quotaByKey);
  const written = writeTopModels(deps.db, input.teamId, nextModels);
  const completedAt = deps.now ? deps.now() : nowMs();
  const finalManualNotes = nextModels.flatMap((m) =>
    m.roleNoteSource === 'manual' && m.roleNote != null && m.roleNote.trim() !== ''
      ? [
          {
            provider: m.provider,
            modelId: canonicalPositioningModelId(m.provider, m.modelId),
            roleNote: m.roleNote.trim(),
          },
        ]
      : [],
  );
  const storedFingerprint = computeOrganizeInputFingerprint({
    candidates: ctx.candidates,
    manualNotes: finalManualNotes,
    memoryExcerpt: ctx.memoryExcerpt,
    projectNames: ctx.projectNames,
    locale,
  });
  recordTopModelsOrganizeMeta(deps.db, input.teamId, {
    lastOrganizedAt: completedAt,
    lastInputFingerprint: storedFingerprint,
  });

  const unverifiedSelected = nextModels.filter(
    (m) => positioning.facts.get(positioningModelKey(m.provider, m.modelId))?.verified !== true,
  ).length;

  return {
    ok: true,
    models: written.models ?? [],
    updatedAt: written.updatedAt,
    previousModels: latestBeforeWrite,
    unverifiedCount: unverifiedSelected,
    cacheHits: positioning.cacheHits,
    webLookups: positioning.webLookups,
  };
}
