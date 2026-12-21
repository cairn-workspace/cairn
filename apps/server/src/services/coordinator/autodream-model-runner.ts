import { type SecretBox, thinkingLevelSchema } from '@cairn/shared';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import type {
  AutoDreamConsolidationRunner,
  AutoDreamModelHint,
  AutoDreamResolvedRunner,
  AutoDreamRunnerContext,
  AutoDreamRunnerOutput,
} from '../memory/memory-autodream.js';
import type { MemoryScope } from '../memory/memory-file-layout.js';
import {
  createLightweightModels,
  type Summarize,
  summarizerFor,
} from '../providers/lightweight-model.js';
import { type CoordinatorModelRoute, coordinatorProviders } from './credentials.js';
import { providerBinding } from './provider-binding.js';

const AUTODREAM_MODEL_TIMEOUT_MS = 45_000;
const FENCED_JSON_RE = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i;

const autoDreamUpdateSchema = z.object({
  relPath: z.string().min(1).max(200),
  content: z.string(),
  removedLines: z.array(z.string()).max(500).optional(),
  normalizedDates: z.number().int().min(0).optional(),
  conflictsResolved: z.number().int().min(0).optional(),
  deadRefsPruned: z.number().int().min(0).optional(),
});

const autoDreamResponseSchema = z.object({
  updates: z.array(autoDreamUpdateSchema).max(64),
});

export interface AutoDreamRouteTarget {
  readonly provider: string;
  readonly modelId: string;
  readonly thinkingLevel: string | null;
  readonly config?: CoordinatorModelRoute['config'];
}

export interface CoordinatorAutoDreamResolverDeps {
  readonly db: Db;
  readonly box?: SecretBox | undefined;
  readonly timeoutMs?: number | undefined;
  readonly resolveProviders?:
    | ((scope: MemoryScope) => { readonly router: AutoDreamRouteTarget } | null)
    | undefined;
  readonly summarizeFactory?:
    | ((route: AutoDreamRouteTarget, scope: MemoryScope) => Summarize | null)
    | undefined;
}

export function buildAutoDreamConsolidationPrompt(ctx: AutoDreamRunnerContext): string {
  const payload = {
    referenceDateIso: ctx.referenceDateIso,
    budgets: {
      maxIndexLines: ctx.maxIndexLines,
      maxIndexBytes: ctx.maxIndexBytes,
      maxTopicBytes: ctx.maxTopicBytes,
    },
    signal: ctx.signal,
    files: ctx.files.map((file) => ({
      relPath: file.relPath,
      protectedLines: file.protectedLines,
      content: file.content,
    })),
  };
  return [
    'Consolidate the following Cairn long-term memory files into clean, accurate Markdown.',
    'Rules:',
    '1. Convert relative dates (yesterday, today, tomorrow, last week, N days ago, Chinese equivalents) to absolute ISO YYYY-MM-DD dates using referenceDateIso.',
    '2. Merge duplicate facts and resolve cross-line semantic contradictions, keeping the newest or most specific fact.',
    '3. Prune dead file references listed in signal.deadFileRefs.',
    '4. Preserve every line listed in protectedLines verbatim.',
    '5. Keep MEMORY.md within budgets.maxIndexLines lines and budgets.maxIndexBytes bytes, and each topic file within budgets.maxTopicBytes bytes.',
    '6. Return ONLY valid JSON with shape {"updates":[{"relPath":"...","content":"...","removedLines":[],"normalizedDates":0,"conflictsResolved":0,"deadRefsPruned":0}]}.',
    JSON.stringify(payload),
  ].join('\n');
}

export function parseAutoDreamRunnerResponse(
  raw: string,
  modelUsed?: string,
): AutoDreamRunnerOutput {
  const trimmed = raw.trim();
  const fenced = FENCED_JSON_RE.exec(trimmed);
  const body = (fenced?.[1] ?? trimmed).trim();
  const parsed = autoDreamResponseSchema.parse(JSON.parse(body));
  return {
    updates: parsed.updates,
    ...(modelUsed !== undefined ? { modelUsed } : {}),
  };
}

function defaultSummarizeForRoute(
  deps: CoordinatorAutoDreamResolverDeps,
  route: AutoDreamRouteTarget,
  scope: MemoryScope,
): Summarize | null {
  if (deps.summarizeFactory !== undefined) {
    return deps.summarizeFactory(route, scope);
  }
  if (deps.box === undefined || route.config === undefined) return null;
  const binding = providerBinding({ db: deps.db, box: deps.box }, scope.teamId, {
    provider: route.provider,
    modelId: route.modelId,
    thinkingLevel: route.thinkingLevel,
    config: route.config,
  });
  const models = createLightweightModels();
  const keys = new Set<string>();
  models.useProvider(
    binding.config,
    async () => {
      const key = await binding.resolveKey();
      if (key) keys.add(key);
      return key;
    },
    binding.observe,
  );
  const thinkingLevel = thinkingLevelSchema.safeParse(route.thinkingLevel);
  return summarizerFor(
    models.models,
    {
      provider: route.provider,
      modelId: route.modelId,
      ...(thinkingLevel.success ? { thinkingLevel: thinkingLevel.data } : { thinkingLevel: null }),
    },
    {
      stage: 'memory-autodream',
      timeoutMs: deps.timeoutMs ?? AUTODREAM_MODEL_TIMEOUT_MS,
      scrub: (message) => {
        let result = message;
        for (const key of keys) {
          if (key.length > 0) result = result.split(key).join('[redacted]');
        }
        return result;
      },
    },
  );
}

export function createCoordinatorAutoDreamResolver(
  deps: CoordinatorAutoDreamResolverDeps,
): (scope: MemoryScope) => AutoDreamResolvedRunner | null {
  return (scope) => {
    const providers =
      deps.resolveProviders !== undefined
        ? deps.resolveProviders(scope)
        : deps.box !== undefined
          ? coordinatorProviders(
              { db: deps.db, box: deps.box },
              scope.teamId,
              scope.projectId ?? null,
              null,
              null,
            )
          : null;
    if (providers === null) return null;
    const route = providers.router;
    const summarize = defaultSummarizeForRoute(deps, route, scope);
    if (summarize === null) return null;
    const modelLabel = `${route.provider}/${route.modelId}`;
    const model: AutoDreamModelHint = {
      model: modelLabel,
      runtime: route.provider,
    };
    const consolidationRunner: AutoDreamConsolidationRunner = async (ctx) => {
      const raw = await summarize(buildAutoDreamConsolidationPrompt(ctx));
      return parseAutoDreamRunnerResponse(raw, modelLabel);
    };
    return { model, consolidationRunner };
  };
}
