import { eq } from 'drizzle-orm';
import { teamTopModels } from '../../db/schema.js';
import type { TeamStreamHub } from '../../system/events.js';
import {
  getActiveTopModelsOrganizeJob,
  startTopModelsOrganizeJob,
} from './top-models-organize-jobs.js';
import { computeTeamOrganizeContext, type OrganizeTopModelsDeps } from './top-models-organizer.js';

export const TOP_MODELS_AUTO_ORGANIZE_TICK_MS = 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface TopModelsAutoOrganizeSchedulerDeps extends OrganizeTopModelsDeps {
  hub?: Pick<TeamStreamHub, 'publish'>;
  tickMs?: number;
  resolveOarOneShot?: () => OrganizeTopModelsDeps['oarOneShot'];
}

export function runTopModelsAutoOrganizeTick(deps: TopModelsAutoOrganizeSchedulerDeps): string[] {
  const now = deps.now ? deps.now() : Date.now();
  const rows = deps.db
    .select({
      teamId: teamTopModels.teamId,
      autoOrganize: teamTopModels.autoOrganize,
      autoOrganizeIntervalHours: teamTopModels.autoOrganizeIntervalHours,
      lastOrganizedAt: teamTopModels.lastOrganizedAt,
      lastInputFingerprint: teamTopModels.lastInputFingerprint,
    })
    .from(teamTopModels)
    .where(eq(teamTopModels.autoOrganize, true))
    .all();

  const started: string[] = [];
  for (const row of rows) {
    if (!row.autoOrganize) continue;
    const intervalHours = row.autoOrganizeIntervalHours > 0 ? row.autoOrganizeIntervalHours : 168;
    const intervalMs = intervalHours * HOUR_MS;
    if (row.lastOrganizedAt !== null && now - row.lastOrganizedAt < intervalMs) {
      continue;
    }
    if (getActiveTopModelsOrganizeJob(deps.db, row.teamId) !== null) {
      continue;
    }
    const ctx = computeTeamOrganizeContext(deps, row.teamId, 'zh-CN', now);
    if (ctx.candidates.length === 0) continue;
    if (row.lastInputFingerprint !== null && row.lastInputFingerprint === ctx.fingerprint) {
      continue;
    }
    const oarOneShot = deps.resolveOarOneShot?.() ?? deps.oarOneShot;
    startTopModelsOrganizeJob(
      {
        ...deps,
        ...(oarOneShot !== undefined ? { oarOneShot } : {}),
      },
      {
        teamId: row.teamId,
        trigger: 'periodic',
        skipIfUnchanged: true,
      },
    );
    started.push(row.teamId);
  }
  return started;
}

export function startTopModelsOrganizeScheduler(deps: TopModelsAutoOrganizeSchedulerDeps): {
  stop: () => void;
} {
  const tickMs = deps.tickMs ?? TOP_MODELS_AUTO_ORGANIZE_TICK_MS;
  const timer = setInterval(() => {
    try {
      runTopModelsAutoOrganizeTick(deps);
    } catch (error) {
      deps.logger?.warn?.({ err: error }, 'top models periodic auto-organize tick failed');
    }
  }, tickMs);
  timer.unref?.();
  return {
    stop: () => clearInterval(timer),
  };
}
