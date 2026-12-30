import { randomUUID } from 'node:crypto';
import {
  SSE_EVENT_TYPES,
  type TopModelsOrganizeEvent,
  type TopModelsOrganizeJobSummary,
  type TopModelsOrganizeTrigger,
} from '@cairn/shared';
import type { TeamStreamHub } from '../../system/events.js';
import { type OrganizeTopModelsDeps, organizeTeamTopModels } from './top-models-organizer.js';

interface TeamJobRecord {
  summary: TopModelsOrganizeJobSummary;
  promise: Promise<TopModelsOrganizeJobSummary>;
}

const jobsByTeam = new Map<string, TeamJobRecord>();

export function getTopModelsOrganizeJob(teamId: string): TopModelsOrganizeJobSummary | null {
  return jobsByTeam.get(teamId)?.summary ?? null;
}

export function getActiveTopModelsOrganizeJob(teamId: string): TopModelsOrganizeJobSummary | null {
  const job = jobsByTeam.get(teamId)?.summary;
  return job && job.status === 'running' ? job : null;
}

export function waitForTopModelsOrganizeJob(
  teamId: string,
): Promise<TopModelsOrganizeJobSummary> | null {
  return jobsByTeam.get(teamId)?.promise ?? null;
}

export function clearTopModelsOrganizeJobsForTest(): void {
  jobsByTeam.clear();
}

function toEvent(summary: TopModelsOrganizeJobSummary): TopModelsOrganizeEvent {
  return {
    type: SSE_EVENT_TYPES.topModelsOrganize,
    ...summary,
  };
}

export function startTopModelsOrganizeJob(
  deps: OrganizeTopModelsDeps & { hub?: Pick<TeamStreamHub, 'publish'> },
  input: {
    teamId: string;
    locale?: string;
    trigger: TopModelsOrganizeTrigger;
    skipIfUnchanged?: boolean;
  },
): { job: TopModelsOrganizeJobSummary; reused: boolean } {
  const existing = jobsByTeam.get(input.teamId);
  if (existing && existing.summary.status === 'running') {
    return { job: existing.summary, reused: true };
  }

  const startedAt = deps.now ? deps.now() : Date.now();
  const jobId = `org_${randomUUID()}`;
  const initialSummary: TopModelsOrganizeJobSummary = {
    jobId,
    status: 'running',
    trigger: input.trigger,
    startedAt,
  };

  const publish = (summary: TopModelsOrganizeJobSummary, reconcile: boolean) => {
    if (!deps.hub) return;
    deps.hub.publish(input.teamId, () => toEvent(summary));
    if (reconcile) {
      deps.hub.publish(input.teamId, () => ({ type: 'reconcile', teamId: input.teamId }));
    }
  };

  const record: TeamJobRecord = {
    summary: initialSummary,
    promise: Promise.resolve(initialSummary),
  };

  record.promise = (async () => {
    try {
      const result = await organizeTeamTopModels(deps, {
        teamId: input.teamId,
        ...(input.locale !== undefined ? { locale: input.locale } : {}),
        ...(input.skipIfUnchanged !== undefined ? { skipIfUnchanged: input.skipIfUnchanged } : {}),
      });
      const finishedAt = deps.now ? deps.now() : Date.now();
      const settled: TopModelsOrganizeJobSummary = result.ok
        ? {
            jobId,
            status: 'completed',
            trigger: input.trigger,
            startedAt,
            finishedAt,
            count: result.models.length,
            models: result.models,
            updatedAt: result.updatedAt,
            previousModels: result.previousModels,
            unverifiedCount: result.unverifiedCount,
            cacheHits: result.cacheHits,
            webLookups: result.webLookups,
            ...(result.skippedUnchanged === true ? { skippedUnchanged: true } : {}),
          }
        : {
            jobId,
            status: 'failed',
            trigger: input.trigger,
            startedAt,
            finishedAt,
            code: result.code,
            error: result.error,
          };
      record.summary = settled;
      publish(settled, settled.status === 'completed' && settled.skippedUnchanged !== true);
      deps.logger?.info?.(
        {
          teamId: input.teamId,
          jobId,
          trigger: input.trigger,
          status: settled.status,
          durationMs: finishedAt - startedAt,
          cacheHits: settled.cacheHits,
          webLookups: settled.webLookups,
          unverifiedCount: settled.unverifiedCount,
          skippedUnchanged: settled.skippedUnchanged,
        },
        'top models organize job settled',
      );
      return settled;
    } catch (error) {
      const finishedAt = deps.now ? deps.now() : Date.now();
      const settled: TopModelsOrganizeJobSummary = {
        jobId,
        status: 'failed',
        trigger: input.trigger,
        startedAt,
        finishedAt,
        code: 'failed',
        error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      };
      record.summary = settled;
      publish(settled, false);
      deps.logger?.warn?.(
        { teamId: input.teamId, jobId, err: error },
        'top models organize job threw unexpectedly',
      );
      return settled;
    }
  })();

  jobsByTeam.set(input.teamId, record);
  publish(initialSummary, false);
  return { job: initialSummary, reused: false };
}
