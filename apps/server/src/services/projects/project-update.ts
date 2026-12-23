import {
  type PatchProjectBody,
  type ProjectModelOverrides,
  projectConvertedNote,
  projectGithubRepoRetargetedNote,
  projectLocalConvertedNote,
  projectRenamedNote,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { insertMessageRow } from '../conversations/transcript.js';
import type { GithubConnectionPin } from '../integrations/github-connection.js';
import { isGithubRepoRef } from './git.js';
import {
  assertGithubRepoReachable,
  assertLocalMachineExists,
  assertNoRunningWork,
  assertProjectGithubBindingCurrent,
  type ProjectPatchDeps,
  type ProjectRow,
  validateLocalProjectTarget,
} from './project-validation.js';
import { assertProjectWritable } from './project-writable.js';

type ConversionInput =
  | { kind: 'github'; githubRepo: string }
  | { kind: 'local'; localPath: string; localMachineId: string | null };

interface RetargetInput {
  githubRepo: string;
}

export async function updateProject(
  deps: ProjectPatchDeps,
  id: string,
  body: PatchProjectBody,
  pairedDeviceId: string | null = null,
): Promise<ProjectRow | null> {
  const { db } = deps;
  const row = db.select().from(project).where(eq(project.id, id)).get();
  if (row === undefined) return null;
  assertProjectWritable(db, row.teamId, row.id);

  const carriesKey =
    body.name !== undefined ||
    body.group !== undefined ||
    body.evidenceStore !== undefined ||
    body.description !== undefined ||
    body.instructions !== undefined ||
    body.maxConcurrent !== undefined ||
    body.repoKind !== undefined ||
    body.githubRepo !== undefined ||
    body.localPath !== undefined ||
    body.localMachineId !== undefined ||
    body.baseBranch !== undefined ||
    body.landingMode !== undefined ||
    body.shipInstruction !== undefined ||
    body.icon !== undefined ||
    body.color !== undefined ||
    body.modelOverrides !== undefined;
  if (!carriesKey) {
    throw new HttpError(
      400,
      'invalid body: nothing to update (at least one of group/name/evidenceStore/description/instructions/shipInstruction/maxConcurrent/repoKind/githubRepo/localPath/localMachineId/baseBranch/landingMode/icon/color/modelOverrides)',
    );
  }

  const name = body.name !== undefined ? body.name.trim() : undefined;
  if (name !== undefined && name === '') {
    throw new HttpError(400, 'invalid body at name: required non-empty');
  }

  let conversion: ConversionInput | undefined;
  let retarget: RetargetInput | undefined;
  let localRetarget: { localPath: string; localMachineId: string | null } | undefined;
  if (body.repoKind !== undefined) {
    if (body.repoKind === 'github') {
      if (row.repoKind === 'github') {
        throw new HttpError(400, 'invalid body at repoKind: project is already github');
      }
      if (row.repoKind !== 'local') {
        throw new HttpError(
          400,
          `invalid body at repoKind: kind conversion only supports local→github, got "${row.repoKind ?? 'plain'}" project`,
        );
      }
      if (body.githubRepo === undefined || !isGithubRepoRef(body.githubRepo)) {
        throw new HttpError(
          400,
          'invalid body at githubRepo: expected "owner/repo" for kind conversion',
        );
      }
      if (body.localPath !== undefined || body.localMachineId !== undefined) {
        const field = body.localPath !== undefined ? 'localPath' : 'localMachineId';
        throw new HttpError(400, `invalid body at ${field}: not allowed for kind "github"`);
      }
      conversion = { kind: 'github', githubRepo: body.githubRepo };
    } else if (body.repoKind === 'local') {
      if (row.repoKind === 'local') {
        throw new HttpError(400, 'invalid body at repoKind: project is already local');
      }
      if (row.repoKind !== 'github') {
        throw new HttpError(
          400,
          `invalid body at repoKind: kind conversion only supports github→local, got "${row.repoKind ?? 'plain'}" project`,
        );
      }
      if (body.githubRepo !== undefined) {
        throw new HttpError(400, 'invalid body at githubRepo: not allowed for kind "local"');
      }
      if (body.localPath === undefined) {
        throw new HttpError(400, 'invalid body at localPath: required for kind conversion');
      }
      const target = await validateLocalProjectTarget(
        db,
        row.teamId,
        body.localMachineId,
        body.localPath,
        {
          skillsDir: deps.skillsDir,
          homeDir: deps.homeDir,
          dataDir: deps.dataDir,
          get workspacesDir() {
            return deps.resolveWorkspacesDir?.();
          },
          reposDir: deps.reposDir,
          attachmentsDir: deps.attachmentsDir,
        },
      );
      conversion = { kind: 'local', ...target };
    } else {
      throw new HttpError(
        400,
        `invalid body at repoKind: kind conversion only supports local→github or github→local, got "${body.repoKind}"`,
      );
    }
  } else if (body.localPath !== undefined) {
    if (row.repoKind !== 'local') {
      throw new HttpError(
        400,
        'invalid body at localPath: only changeable via github→local kind conversion (carry repoKind)',
      );
    }
    localRetarget = await validateLocalProjectTarget(
      db,
      row.teamId,
      body.localMachineId !== undefined ? body.localMachineId : row.localMachineId,
      body.localPath,
      {
        skillsDir: deps.skillsDir,
        homeDir: deps.homeDir,
        dataDir: deps.dataDir,
        get workspacesDir() {
          return deps.resolveWorkspacesDir?.();
        },
        reposDir: deps.reposDir,
        attachmentsDir: deps.attachmentsDir,
      },
    );
  } else if (body.githubRepo !== undefined) {
    if (row.repoKind !== 'github') {
      throw new HttpError(
        400,
        'invalid body at githubRepo: only changeable via local→github kind conversion (carry repoKind)',
      );
    }
    if (!isGithubRepoRef(body.githubRepo)) {
      throw new HttpError(400, 'invalid body at githubRepo: expected "owner/repo"');
    }
    if (body.githubRepo !== row.githubRepo) {
      retarget = { githubRepo: body.githubRepo };
    }
  }

  let bindingPin: GithubConnectionPin | null = null;
  const githubConversion = conversion?.kind === 'github' ? conversion : undefined;
  if (githubConversion !== undefined || retarget !== undefined) {
    const ref = githubConversion?.githubRepo ?? retarget?.githubRepo ?? '';
    const binding = await assertGithubRepoReachable(deps, row.teamId, ref);
    bindingPin = binding.pin;
    const probe = binding.probe;
    if (
      retarget !== undefined &&
      probe.fullName !== null &&
      probe.fullName.toLowerCase() !== ref.toLowerCase()
    ) {
      deps.logger?.info(
        { projectId: id, from: ref, to: probe.fullName },
        `github repo renamed: ${ref} now answers as ${probe.fullName}; consider updating the project`,
      );
    }
  }

  const description =
    body.description !== undefined
      ? body.description !== null && body.description.trim() !== ''
        ? body.description
        : null
      : undefined;

  const nextName = name ?? row.name;
  const nextRepoKind = conversion?.kind ?? row.repoKind;
  const nextGithubRepo =
    githubConversion?.githubRepo ??
    (conversion?.kind === 'local' ? null : (retarget?.githubRepo ?? row.githubRepo));
  const nextLocalPath =
    conversion?.kind === 'github'
      ? null
      : conversion?.kind === 'local'
        ? conversion.localPath
        : (localRetarget?.localPath ?? row.localPath);
  let nextLocalMachineId =
    conversion?.kind === 'github'
      ? null
      : conversion?.kind === 'local'
        ? conversion.localMachineId
        : (localRetarget?.localMachineId ?? row.localMachineId);
  if (conversion?.kind !== 'local' && body.localMachineId !== undefined) {
    if (body.localMachineId !== null) {
      if (nextRepoKind !== 'local') {
        throw new HttpError(400, 'invalid body at localMachineId: only allowed for local projects');
      }
      assertLocalMachineExists(db, row.teamId, body.localMachineId);
      nextLocalMachineId = body.localMachineId;
    } else {
      nextLocalMachineId = null;
    }
  }
  const nextDescription = description !== undefined ? description : row.description;
  const values = {
    name: nextName,
    group: body.group !== undefined ? body.group : row.group,
    evidenceStore: body.evidenceStore ?? row.evidenceStore,
    repoKind: nextRepoKind,
    githubRepo: nextGithubRepo,
    localPath: nextLocalPath,
    localMachineId: nextLocalMachineId,
    description: nextDescription,
    instructions:
      body.instructions === undefined
        ? row.instructions
        : body.instructions === null || body.instructions.trim() === ''
          ? null
          : body.instructions,
    shipInstruction:
      body.shipInstruction === undefined
        ? row.shipInstruction
        : body.shipInstruction === null || body.shipInstruction.trim() === ''
          ? null
          : body.shipInstruction,
    maxConcurrent: body.maxConcurrent !== undefined ? body.maxConcurrent : row.maxConcurrent,
    baseBranch: body.baseBranch !== undefined ? body.baseBranch : row.baseBranch,
    autonomy:
      body.landingMode !== undefined
        ? { ...(row.autonomy ?? {}), landingMode: body.landingMode }
        : row.autonomy,
    icon: body.icon !== undefined ? body.icon : row.icon,
    color: body.color !== undefined ? body.color : row.color,
    modelOverrides:
      body.modelOverrides === undefined
        ? row.modelOverrides
        : mergedModelOverrides(row.modelOverrides, body.modelOverrides),
  };
  db.transaction(
    (tx) => {
      assertProjectWritable(tx as unknown as Db, row.teamId, row.id);
      assertProjectGithubBindingCurrent(tx, row.teamId, bindingPin, pairedDeviceId);

      if (conversion !== undefined) assertNoRunningWork(tx, id);
      tx.update(project).set(values).where(eq(project.id, id)).run();
    },
    { behavior: 'immediate' },
  );

  const renamed = name !== undefined && name !== row.name;
  if (conversion !== undefined) {
    insertProjectNote(
      deps,
      id,
      conversion.kind === 'github'
        ? projectConvertedNote({ githubRepo: conversion.githubRepo })
        : projectLocalConvertedNote(),
    );
  } else {
    if (retarget !== undefined) {
      insertProjectNote(
        deps,
        id,
        projectGithubRepoRetargetedNote({
          from: row.githubRepo ?? '',
          to: retarget.githubRepo,
        }),
      );
    }
    if (renamed) {
      insertProjectNote(deps, id, projectRenamedNote({ from: row.name, to: nextName }));
    }
  }

  const updated = db.select().from(project).where(eq(project.id, id)).get();
  if (updated === undefined) throw new Error(`project ${id} missing after update`);
  return updated;
}

function mergedModelOverrides(
  current: ProjectModelOverrides | null,
  patch: NonNullable<PatchProjectBody['modelOverrides']>,
): ProjectModelOverrides | null {
  const next: ProjectModelOverrides = { ...current };
  const choice = patch.coordinator;
  if (choice === null) delete next.coordinator;
  else if (choice !== undefined) next.coordinator = choice;
  return Object.keys(next).length > 0 ? next : null;
}

function insertProjectNote(deps: ProjectPatchDeps, projectId: string, content: string): void {
  const rows = deps.db
    .select({ latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(eq(todo.projectId, projectId))
    .all();
  const conversationIds = rows.map((r) => r.latestBuildId).filter((v): v is string => v !== null);
  for (const conversationId of conversationIds) {
    insertMessageRow(deps, conversationId, {
      id: newRecordId(),
      role: 'system',
      content,
      createdAt: nowMs(),
    });
  }
}
