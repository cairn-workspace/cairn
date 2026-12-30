import {
  devinSweVariant,
  type MachineAccountEntry,
  modelSourceVendor,
  quotaWindowMetersModel,
  ROLE_NOTE_MAX,
  type TopModel,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import type { SecretBox } from '../../lib/secrets.js';
import { readMemoryDocument } from '../../memory/memory-files.js';
import { runCoordinatorOneShot } from '../coordinator/coordinator-oneshot.js';
import { listActiveTeamMachines } from './providers.js';
import { listLiveModelCatalog, readTopModels, writeTopModels } from './top-models.js';

export type OrganizerQuotaHealth = 'healthy' | 'low' | 'unknown';

interface CandidateModel {
  provider: string;
  modelId: string;
  label: string;
  providerLabel: string;
  quotaHealth: OrganizerQuotaHealth;
}

export interface OrganizeTopModelsDeps {
  db: Db;
  box?: SecretBox;
  dataDir?: string;
  logger?: Logger;
  now?: () => number;
  oarOneShot?: Parameters<typeof runCoordinatorOneShot>[0]['oarOneShot'];
}

export interface OrganizeTopModelsInput {
  teamId: string;
  locale?: string;
}

export type OrganizeTopModelsResult =
  | {
      ok: true;
      models: TopModel[];
      updatedAt: number | null;
      previousModels: TopModel[];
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

function canonicalModelId(providerId: string, modelId: string): string {
  return providerId === 'devin' ? (devinSweVariant(modelId)?.baseId ?? modelId) : modelId;
}

function modelKeyOf(provider: string, modelId: string): string {
  return `${provider}\0${canonicalModelId(provider, modelId)}`;
}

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
  provider: string,
  runtime: string,
  modelId: string,
  now: number,
  machineId?: string,
): OrganizerQuotaHealth {
  const vendor = modelSourceVendor({ provider, runtime });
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

function collectCandidates(
  deps: OrganizeTopModelsDeps,
  teamId: string,
  now: number,
): CandidateModel[] {
  const catalog = listLiveModelCatalog(deps.db, teamId, { runnableOnly: true });
  const machines = listActiveTeamMachines(deps.db, teamId);
  const byKey = new Map<string, CandidateModel>();
  for (const src of catalog.sources) {
    const providerLabel = src.providerLabel ?? src.provider;
    for (const m of src.models) {
      const key = modelKeyOf(src.provider, m.id);
      const quotaHealth = modelQuotaHealthOnMachines(
        machines,
        src.provider,
        src.runtime,
        m.id,
        now,
        src.machineId,
      );
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          provider: src.provider,
          modelId: m.id,
          label: m.name || m.id,
          providerLabel,
          quotaHealth,
        });
      } else if (existing.quotaHealth !== 'healthy' && quotaHealth === 'healthy') {
        existing.quotaHealth = 'healthy';
      }
    }
  }
  return [...byKey.values()];
}

function readTeamBackground(
  deps: OrganizeTopModelsDeps,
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

function buildOrganizePrompt(input: {
  candidates: CandidateModel[];
  previousModels: TopModel[];
  memoryExcerpt: string;
  projectNames: string[];
  locale: string;
}): string {
  const lang = targetLanguageName(input.locale);
  const noteCap = lang.isZh ? '36 characters' : '80 characters';
  const candidateLines = input.candidates.map(
    (c) =>
      `- provider="${c.provider}", modelId="${c.modelId}", name="${c.label}", source="${c.providerLabel}", quota="${c.quotaHealth}"`,
  );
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
    'Rules:',
    '- Pick 3 to 5 distinct models (or all available if fewer than 3). Order them so #1 is the best all-round everyday default.',
    '- Strictly choose ONLY from the Available models list below using exact `provider` and `modelId` values. Do not invent models.',
    '- Prefer `quota="healthy"` or `quota="unknown"` over `quota="low"` when choosing primary slots.',
    '- Do NOT assume the user is only a programmer. Tailor picks and notes to the real user background below (or broad everyday work if none is given).',
    `- Write each \`roleNote\` as one short plain-language sentence in ${lang.name} (<= ${noteCap}, no quotes, no markdown) telling the Coordinator when to choose that model.`,
    '- Existing manual-locked notes will be preserved verbatim by the server; keep those models if they still fit well.',
    '',
    'User background:',
    ...backgroundLines,
    '',
    ...(manualLines.length > 0 ? ['Existing locked manual notes:', ...manualLines, ''] : []),
    'Available models:',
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

export async function organizeTeamTopModels(
  deps: OrganizeTopModelsDeps,
  input: OrganizeTopModelsInput,
): Promise<OrganizeTopModelsResult> {
  const now = deps.now ? deps.now() : nowMs();
  const locale = input.locale?.trim() || 'zh-CN';
  const { isZh } = targetLanguageName(locale);
  const candidates = collectCandidates(deps, input.teamId, now);
  if (candidates.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'no_available_models',
      error: 'No runnable models are available in your connected subscriptions.',
    };
  }
  const previousModels = readTopModels(deps.db, input.teamId, deps.logger).models ?? [];
  const { memoryExcerpt, projectNames } = readTeamBackground(deps, input.teamId);
  const prompt = buildOrganizePrompt({
    candidates,
    previousModels,
    memoryExcerpt,
    projectNames,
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
      timeoutMs: 25_000,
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

  const candidateByKey = new Map(candidates.map((c) => [modelKeyOf(c.provider, c.modelId), c]));
  const prevByKey = new Map(previousModels.map((m) => [modelKeyOf(m.provider, m.modelId), m]));
  const seen = new Set<string>();
  const nextModels: TopModel[] = [];

  for (const item of rawModels) {
    if (nextModels.length >= MAX_ORGANIZED_MODELS) break;
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as { provider?: unknown; modelId?: unknown; roleNote?: unknown };
    if (typeof rec.provider !== 'string' || typeof rec.modelId !== 'string') continue;
    const key = modelKeyOf(rec.provider.trim(), rec.modelId.trim());
    const valid = candidateByKey.get(key);
    if (!valid || seen.has(key)) continue;
    seen.add(key);

    const prev = prevByKey.get(key);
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
    nextModels.push(entry);
  }

  if (nextModels.length === 0) {
    return {
      ok: false,
      status: 422,
      code: 'invalid_ai_output',
      error:
        'AI did not pick any usable models from your current subscriptions; your existing favorites were kept unchanged.',
    };
  }

  const written = writeTopModels(deps.db, input.teamId, nextModels);
  return {
    ok: true,
    models: written.models ?? [],
    updatedAt: written.updatedAt,
    previousModels,
  };
}
