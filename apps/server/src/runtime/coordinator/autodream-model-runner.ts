import type { SecretBox } from '@cairn/shared';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import type {
  AutoDreamConsolidationRunner,
  AutoDreamModelHint,
  AutoDreamResolvedRunner,
  AutoDreamRunnerContext,
  AutoDreamRunnerOutput,
} from '../../memory/memory-autodream.js';
import type { MemoryScope } from '../../memory/memory-file-layout.js';
import { harnessRuntimeForTeamProvider } from '../../runtime/tasks/dispatch-eligibility.js';
import { type OarOneShotExecutor, runCoordinatorOneShot } from './coordinator-oneshot.js';
import { coordinatorRoute } from './coordinator-route.js';
import type { CoordinatorModelRoute } from './credentials.js';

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
  readonly oarOneShot?: OarOneShotExecutor | undefined;
  readonly timeoutMs?: number | undefined;
  readonly resolveProviders?:
    | ((scope: MemoryScope) => { readonly router: AutoDreamRouteTarget } | null)
    | undefined;
  readonly summarizeFactory?:
    | ((
        route: AutoDreamRouteTarget,
        scope: MemoryScope,
      ) => ((prompt: string) => Promise<string>) | null)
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
    '3. Keep only what entries state: merging never adds a new claim, infers an unstated owner preference, or turns a hedged line into a firm one.',
    '4. Prune dead file references listed in signal.deadFileRefs.',
    '5. Preserve every line listed in protectedLines verbatim.',
    '6. Keep MEMORY.md within budgets.maxIndexLines lines and budgets.maxIndexBytes bytes, and each topic file within budgets.maxTopicBytes bytes.',
    '7. Return ONLY valid JSON with shape {"updates":[{"relPath":"...","content":"...","removedLines":[],"normalizedDates":0,"conflictsResolved":0,"deadRefsPruned":0}]}.',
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

export function createCoordinatorAutoDreamResolver(
  deps: CoordinatorAutoDreamResolverDeps,
): (scope: MemoryScope) => AutoDreamResolvedRunner | null {
  return (scope) => {
    if (deps.resolveProviders !== undefined) {
      const providers = deps.resolveProviders(scope);
      if (providers === null) return null;
      const route = providers.router;
      const summarize = deps.summarizeFactory ? deps.summarizeFactory(route, scope) : null;
      if (summarize === null) return null;
      const modelLabel = `${route.provider}/${route.modelId}`;
      const model: AutoDreamModelHint = { model: modelLabel, runtime: route.provider };
      const consolidationRunner: AutoDreamConsolidationRunner = async (ctx) => {
        const raw = await summarize(buildAutoDreamConsolidationPrompt(ctx));
        return parseAutoDreamRunnerResponse(raw, modelLabel);
      };
      return { model, consolidationRunner };
    }
    const rule = coordinatorRoute(deps.db, scope.teamId, scope.projectId ?? null, null);
    if (rule === null) return null;
    const runtime = harnessRuntimeForTeamProvider(deps.db, scope.teamId, rule.provider);
    if (runtime !== 'pi' && deps.oarOneShot === undefined && deps.summarizeFactory === undefined) {
      return null;
    }
    if (runtime === 'pi' && deps.box === undefined && deps.summarizeFactory === undefined) {
      return null;
    }
    const modelLabel = `${rule.provider}/${rule.modelId}`;
    const model: AutoDreamModelHint = { model: modelLabel, runtime: rule.provider };
    const consolidationRunner: AutoDreamConsolidationRunner = async (ctx) => {
      if (deps.summarizeFactory !== undefined) {
        const summarize = deps.summarizeFactory(
          {
            provider: rule.provider,
            modelId: rule.modelId,
            thinkingLevel: rule.thinkingLevel ?? null,
          },
          scope,
        );
        if (summarize === null) throw new Error('autodream summarizer unavailable');
        return parseAutoDreamRunnerResponse(
          await summarize(buildAutoDreamConsolidationPrompt(ctx)),
          modelLabel,
        );
      }
      const res = await runCoordinatorOneShot(
        { db: deps.db, box: deps.box, oarOneShot: deps.oarOneShot },
        {
          teamId: scope.teamId,
          projectId: scope.projectId ?? null,
          purpose: 'autodream',
          prompt: buildAutoDreamConsolidationPrompt(ctx),
          timeoutMs: deps.timeoutMs ?? AUTODREAM_MODEL_TIMEOUT_MS,
        },
      );
      if (!res.ok) throw new Error(res.error);
      return parseAutoDreamRunnerResponse(res.text, modelLabel);
    };
    return { model, consolidationRunner };
  };
}
