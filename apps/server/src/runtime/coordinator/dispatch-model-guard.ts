import { devinSweVariant, type TaskSegment, WORKSPACE_MARKERS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { listLiveModelCatalog, readTopModels } from '../../accounts/providers/top-models.js';
import { project } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { readMemoryDocument } from '../../memory/memory-files.js';
import { isStaleMemoryLine } from '../../memory/memory-stale-rules.js';
import {
  type CoordinatorMcpDeps,
  resolveDispatchTodoOrigin,
} from './oar-coordinator-mcp-validation.js';

const CHINESE_FAMILY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  deepseek: ['深度求索'],
  qwen: ['千问', '通义'],
  doubao: ['豆包'],
  kimi: ['月之暗面'],
  glm: ['智谱'],
  claude: ['克劳德'],
  gemini: ['双子座'],
};

const GENERIC_MODEL_TOKENS = new Set([
  'flash',
  'pro',
  'mini',
  'lite',
  'nano',
  'turbo',
  'preview',
  'latest',
  'beta',
  'alpha',
  'chat',
  'code',
  'coder',
  'instruct',
  'thinking',
  'reasoning',
  'fast',
  'slow',
  'base',
  'free',
  'high',
  'medium',
  'low',
  'model',
  'max',
  'plus',
  'ultra',
  'super',
  'standard',
  'default',
  'auto',
  'experimental',
  'exp',
  'new',
  'old',
]);

const SHORT_FAMILY_TOKENS = new Set(['o1', 'o3', 'o4', 'glm', 'phi', 'yi']);

function normalizeProviderAlias(providerId: string): string {
  const trimmed = providerId.trim();
  return trimmed === 'claude' ? 'claude-code' : trimmed;
}

function canonicalModelId(providerId: string, modelId: string): string {
  return providerId === 'devin' ? (devinSweVariant(modelId)?.baseId ?? modelId) : modelId;
}

function sameModelRef(
  a: { readonly provider: string; readonly modelId: string },
  b: { readonly provider: string; readonly modelId: string },
): boolean {
  const provA = normalizeProviderAlias(a.provider);
  const provB = normalizeProviderAlias(b.provider);
  return (
    provA === provB && canonicalModelId(provA, a.modelId) === canonicalModelId(provB, b.modelId)
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesAsciiBoundary(haystack: string, needle: string): boolean {
  const trimmed = needle.trim();
  if (!trimmed) return false;
  return new RegExp(`(?<![a-z0-9])${escapeRegExp(trimmed)}(?![a-z0-9])`, 'i').test(haystack);
}

function matchesExactRefBoundary(haystack: string, needle: string): boolean {
  const trimmed = needle.trim();
  if (!trimmed) return false;
  return new RegExp(`(?<![a-z0-9._/-])${escapeRegExp(trimmed)}(?![a-z0-9._/-])`, 'i').test(haystack);
}

function collectDistinctiveTokens(raw: string): string[] {
  const tokens = new Set<string>();
  for (const chunk of raw.split(/[\s/_:()[\],+]+/)) {
    const lower = chunk.trim().toLowerCase();
    if (!lower) continue;
    if (/^gpt-\d+[a-z]?$/i.test(lower)) tokens.add(lower);
    for (const part of lower.split('-')) {
      const token = part.trim();
      if (!token) continue;
      if (GENERIC_MODEL_TOKENS.has(token)) continue;
      if (/^v?\d+(?:\.\d+)*$/.test(token)) continue;
      if (SHORT_FAMILY_TOKENS.has(token) || token.length >= 4) {
        tokens.add(token);
      }
    }
  }
  return [...tokens];
}

function textMentionsModelInChat(
  text: string,
  ref: { readonly provider: string; readonly modelId: string },
  modelName: string | undefined,
  providerLabel: string | undefined,
): boolean {
  if (!text.trim()) return false;
  const normProv = normalizeProviderAlias(ref.provider);
  const bareProv = normProv.replace(/^acp:/i, '');
  const exactRefs = [
    `${ref.provider}/${ref.modelId}`,
    `${normProv}/${ref.modelId}`,
    ref.modelId,
  ];
  for (const candidate of exactRefs) {
    if (matchesExactRefBoundary(text, candidate)) return true;
  }
  const tokens = new Set<string>(collectDistinctiveTokens(ref.modelId));
  if (modelName) {
    for (const token of collectDistinctiveTokens(modelName)) tokens.add(token);
  }
  for (const candidate of [ref.provider, normProv, bareProv, providerLabel ?? '']) {
    const lower = candidate.trim().toLowerCase();
    if (!lower || lower === 'acp' || lower === 'pi') continue;
    if (matchesAsciiBoundary(text, candidate)) return true;
    const aliases = CHINESE_FAMILY_ALIASES[lower];
    if (aliases?.some((alias) => text.includes(alias))) return true;
  }
  for (const token of tokens) {
    if (matchesAsciiBoundary(text, token)) return true;
    const aliases = CHINESE_FAMILY_ALIASES[token];
    if (aliases?.some((alias) => text.includes(alias))) return true;
  }
  return false;
}

function textAuthorizesExactModelRef(
  text: string,
  ref: { readonly provider: string; readonly modelId: string },
): boolean {
  if (!text.trim()) return false;
  const normProv = normalizeProviderAlias(ref.provider);
  return (
    matchesExactRefBoundary(text, `${ref.provider}/${ref.modelId}`) ||
    matchesExactRefBoundary(text, `${normProv}/${ref.modelId}`) ||
    matchesExactRefBoundary(text, ref.modelId)
  );
}

function stripUntrustedWorkerOutput(text: string): string {
  return text.replace(/<untrusted_worker_output[^>]*>[\s\S]*?<\/untrusted_worker_output>/gi, '');
}

function activeMemoryContent(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !isStaleMemoryLine(line))
    .join('\n');
}

export function assertDispatchModelAuthorized(input: {
  readonly deps: Pick<
    CoordinatorMcpDeps,
    'db' | 'teamId' | 'threadId' | 'dataDir' | 'turnPrompt' | 'turnOwnerMessageIds'
  >;
  readonly parsedModel: { readonly provider: string; readonly modelId: string };
  readonly ownerModel: { readonly provider: string; readonly modelId: string } | null;
  readonly projectId: string | undefined;
  readonly machineId: string | undefined;
  readonly explicitOwnerSegments: readonly TaskSegment[];
  readonly targetTodoRow: {
    readonly spec?: string | null;
    readonly request?: { readonly segments: readonly TaskSegment[] } | null;
  } | null;
  readonly lineageTodoRow: {
    readonly spec?: string | null;
    readonly request?: { readonly segments: readonly TaskSegment[] } | null;
  } | null;
}): void {
  const { deps, parsedModel, ownerModel } = input;
  if (ownerModel !== null) return;
  if (deps.threadId == null) return;

  const currentTopModels = readTopModels(deps.db, deps.teamId).models ?? [];
  if (currentTopModels.some((entry) => sameModelRef(entry, parsedModel))) return;

  const catalog = listLiveModelCatalog(deps.db, deps.teamId, {
    provider: parsedModel.provider,
    ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
  });
  let modelName: string | undefined;
  let providerLabel: string | undefined;
  for (const src of catalog.sources) {
    const matched = src.models.find((m) => sameModelRef({ provider: src.provider, modelId: m.id }, parsedModel));
    if (matched !== undefined) {
      modelName = matched.name;
      providerLabel = src.providerLabel;
      break;
    }
  }

  const originSegments =
    resolveDispatchTodoOrigin(deps as CoordinatorMcpDeps, '').request?.segments ?? [];
  const ownerChatTexts: string[] = [];
  for (const segment of originSegments) {
    if (segment.author === 'owner' && segment.text.trim()) ownerChatTexts.push(segment.text);
  }
  for (const segment of input.explicitOwnerSegments) {
    if (segment.author === 'owner' && segment.text.trim()) ownerChatTexts.push(segment.text);
  }
  for (const row of [input.targetTodoRow, input.lineageTodoRow]) {
    if (!row) continue;
    for (const segment of row.request?.segments ?? []) {
      if (segment.author === 'owner' && segment.text.trim()) ownerChatTexts.push(segment.text);
    }
    if (row.spec?.trim()) ownerChatTexts.push(row.spec);
  }
  if (
    ownerChatTexts.some((text) =>
      textMentionsModelInChat(text, parsedModel, modelName, providerLabel),
    )
  ) {
    return;
  }

  if (input.projectId !== undefined) {
    const row = deps.db
      .select({ instructions: project.instructions })
      .from(project)
      .where(eq(project.id, input.projectId))
      .get();
    if (row?.instructions && textAuthorizesExactModelRef(row.instructions, parsedModel)) {
      return;
    }
  }

  if (deps.dataDir !== undefined) {
    const scopes: Array<{ teamId: string; projectId: string | null }> = [
      { teamId: deps.teamId, projectId: null },
    ];
    if (input.projectId !== undefined) {
      scopes.push({ teamId: deps.teamId, projectId: input.projectId });
    }
    for (const scope of scopes) {
      const doc = readMemoryDocument(deps.dataDir, scope, WORKSPACE_MARKERS.memoryIndex);
      if (doc !== null && textAuthorizesExactModelRef(activeMemoryContent(doc.content), parsedModel)) {
        return;
      }
    }
  }

  if (ownerChatTexts.length === 0) {
    const rawTurnPrompt = deps.turnPrompt?.() ?? '';
    const cleaned = stripUntrustedWorkerOutput(rawTurnPrompt);
    if (textAuthorizesExactModelRef(cleaned, parsedModel)) return;
  }

  const requestedRef = `${parsedModel.provider}/${parsedModel.modelId}`;
  if (currentTopModels.length > 0) {
    const listed = currentTopModels.map((m) => `${m.provider}/${m.modelId}`).join(', ');
    throw new HttpError(
      400,
      `Model "${requestedRef}" is not in current 常用模型 and was not named by the owner. Current 常用模型: ${listed}. Omit \`model\` to use the 1st available model in 常用模型, or pass one of the listed models.`,
    );
  }
  throw new HttpError(
    400,
    `Model "${requestedRef}" is not in current 常用模型 (empty — no 常用模型 configured) and was not named by the owner. Omit \`model\` so Cairn uses the Coordinator default model.`,
  );
}
