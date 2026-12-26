import {
  createProjectBodySchema,
  type PatchProjectBody,
  patchProjectBodySchema,
  type SecretBox,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { toProjectRecord } from '../projects/git.js';
import { createProject, updateProject } from '../projects/projects.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';

export const COORDINATOR_REGULAR_PROJECT_FIELDS = [
  'name',
  'description',
  'instructions',
  'shipInstruction',
  'baseBranch',
  'maxConcurrent',
  'group',
  'icon',
  'color',
] as const;

export const COORDINATOR_RESTRICTED_PROJECT_FIELDS = [
  'repoKind',
  'githubRepo',
  'localPath',
  'localMachineId',
  'repositories',
  'landingMode',
  'evidenceStore',
  'modelOverrides',
  'delete',
  'archive',
  'secrets',
  'env',
] as const;

export interface CoordinatorUpdateProjectDeps {
  readonly db: Db;
  readonly teamId: string;
  readonly secretBox: SecretBox;
  readonly convHub?: ConversationStreamHub;
  readonly hub?: TeamStreamHub;
  readonly dataDir?: string;
  readonly reposDir?: string;
  readonly attachmentsDir: string;
  readonly defaultProjectId?: string | null;
}

export function projectSettingsHref(projectId: string): string {
  return `/app/project/${encodeURIComponent(projectId)}/settings`;
}

export async function invokeCoordinatorUpdateProject(
  deps: CoordinatorUpdateProjectDeps,
  rawArgs: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const rawProjectId = rawArgs.projectId;
  const targetProjectId =
    typeof rawProjectId === 'string' && rawProjectId.trim() !== ''
      ? rawProjectId.trim()
      : (deps.defaultProjectId ?? null);

  if (targetProjectId === null) {
    return {
      ok: false,
      error: 'projectId is required when no project is bound to the current conversation.',
    };
  }

  const row = deps.db
    .select()
    .from(project)
    .where(and(eq(project.id, targetProjectId), eq(project.teamId, deps.teamId)))
    .get();
  if (row === undefined) {
    return { ok: false, error: `Project "${targetProjectId}" was not found in this team.` };
  }

  const restrictedFields: string[] = [];
  for (const field of COORDINATOR_RESTRICTED_PROJECT_FIELDS) {
    if (rawArgs[field] !== undefined) {
      restrictedFields.push(field);
    }
  }
  if (restrictedFields.length > 0) {
    const settingsUrl = projectSettingsHref(row.id);
    return {
      ok: false,
      restricted: true,
      projectId: row.id,
      projectName: row.name,
      restrictedFields,
      message: `Restricted project settings (${restrictedFields.join(', ')}) must be changed in Project Settings.`,
      settingsUrl,
      actionButton: {
        type: 'link',
        label: `Open ${row.name} settings`,
        url: settingsUrl,
      },
    };
  }

  const patchInput: Record<string, unknown> = {};
  for (const field of COORDINATOR_REGULAR_PROJECT_FIELDS) {
    if (rawArgs[field] !== undefined) {
      patchInput[field] = rawArgs[field];
    }
  }
  if (Object.keys(patchInput).length === 0) {
    return {
      ok: false,
      error: `Provide at least one project setting to update (${COORDINATOR_REGULAR_PROJECT_FIELDS.join(', ')}).`,
    };
  }

  const parsed = patchProjectBodySchema.safeParse(patchInput);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  }

  const updated = await updateProject(
    {
      db: deps.db,
      box: deps.secretBox,
      ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
      ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
      ...(deps.reposDir !== undefined ? { reposDir: deps.reposDir } : {}),
      attachmentsDir: deps.attachmentsDir,
    },
    row.id,
    parsed.data as PatchProjectBody,
  );
  if (updated === null) {
    return { ok: false, error: `Project "${row.id}" was not found.` };
  }
  announceProject(deps, row.id);

  return {
    ok: true,
    project: toProjectRecord(updated, undefined),
    settingsUrl: projectSettingsHref(updated.id),
  };
}

function announceProject(deps: CoordinatorUpdateProjectDeps, projectId: string): void {
  deps.hub?.publish(deps.teamId, () => ({ type: SSE_EVENT_TYPES.projectUpdated, projectId }));
}

export async function invokeCoordinatorCreateProject(
  deps: CoordinatorUpdateProjectDeps,
  rawArgs: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const restrictedFields: string[] = [];
  for (const field of ['kind', ...COORDINATOR_RESTRICTED_PROJECT_FIELDS]) {
    if (rawArgs[field] !== undefined) {
      restrictedFields.push(field);
    }
  }
  if (restrictedFields.length > 0) {
    return {
      ok: false,
      restricted: true,
      restrictedFields,
      message: `create_project only accepts name; connect a repository or configure restricted settings (${restrictedFields.join(', ')}) via request_project_code or Project Settings.`,
    };
  }

  const parsed = createProjectBodySchema.safeParse({ name: rawArgs.name });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  }

  const created = await createProject(
    {
      db: deps.db,
      box: deps.secretBox,
      reposDir: deps.reposDir ?? '',
      ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
      attachmentsDir: deps.attachmentsDir,
    },
    { name: parsed.data.name, teamId: deps.teamId },
  );
  announceProject(deps, created.id);

  return {
    ok: true,
    project: toProjectRecord(created, undefined),
    settingsUrl: projectSettingsHref(created.id),
  };
}
