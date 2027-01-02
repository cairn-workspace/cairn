import {
  findDuplicateProjectRepository,
  type PatchProjectBody,
  type ProjectModelOverrides,
  type ProjectRepository,
  parseGithubRepoInput,
  projectConvertedNote,
  projectGithubRepoRetargetedNote,
  projectLocalConvertedNote,
  projectRenamedNote,
  projectRepositoryLabel,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { project, todo } from '../../db/schema.js';
import type { GithubConnectionPin } from '../../integrations/github-connection.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  dedupeInstructionLines,
  dedupeProjectMemoryAgainstInstructions,
} from '../../memory/project-instruction-dedupe.js';
import { insertMessageRow } from '../../runtime/conversations/transcript.js';
import { isGithubRepoRef, repositoriesOfProjectRow } from './git.js';
import {
  assertGithubRepoReachable,
  assertLocalMachineExists,
  assertNoRunningWork,
  assertProjectGithubBindingCurrent,
  normalizeLocalMachineId,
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
    body.preferredMachineId !== undefined ||
    body.repositories !== undefined ||
    body.baseBranch !== undefined ||
    body.landingMode !== undefined ||
    body.proactivity !== undefined ||
    body.shipInstruction !== undefined ||
    body.icon !== undefined ||
    body.color !== undefined ||
    body.modelOverrides !== undefined;
  if (!carriesKey) {
    throw new HttpError(
      400,
      'invalid body: nothing to update (at least one of group/name/evidenceStore/description/instructions/shipInstruction/maxConcurrent/repoKind/githubRepo/localPath/localMachineId/preferredMachineId/repositories/baseBranch/landingMode/proactivity/icon/color/modelOverrides)',
    );
  }

  const name = body.name !== undefined ? body.name.trim() : undefined;
  if (name !== undefined && name === '') {
    throw new HttpError(400, 'invalid body at name: required non-empty');
  }

  let nextPreferredMachineId = row.preferredMachineId;
  if (body.preferredMachineId !== undefined) {
    const normalizedPreferred = normalizeLocalMachineId(body.preferredMachineId);
    if (normalizedPreferred !== null) {
      assertLocalMachineExists(db, row.teamId, normalizedPreferred, 'preferredMachineId');
      nextPreferredMachineId = normalizedPreferred;
    } else {
      nextPreferredMachineId = null;
    }
  }

  if (body.repositories !== undefined) {
    if (
      body.repoKind !== undefined ||
      body.githubRepo !== undefined ||
      body.localPath !== undefined ||
      body.localMachineId !== undefined ||
      body.baseBranch !== undefined
    ) {
      throw new HttpError(
        400,
        'Send repositories on its own without repoKind, githubRepo, localPath, localMachineId or baseBranch.',
      );
    }
    if (row.repoKind === 'hosted') {
      throw new HttpError(400, 'Hosted projects are read-only and cannot change repositories.');
    }
    const localRoots = {
      skillsDir: deps.skillsDir,
      homeDir: deps.homeDir,
      dataDir: deps.dataDir,
      get workspacesDir() {
        return deps.resolveWorkspacesDir?.();
      },
      reposDir: deps.reposDir,
      attachmentsDir: deps.attachmentsDir,
    };
    const normalized: ProjectRepository[] = [];
    let bindingPin: GithubConnectionPin | null = null;
    for (const entry of body.repositories) {
      const baseBranch = entry.baseBranch?.trim() ? entry.baseBranch.trim() : null;
      if (entry.repoKind === 'github') {
        const raw = entry.githubRepo?.trim() ?? '';
        const parsed = parseGithubRepoInput(raw);
        if (parsed === null) {
          throw new HttpError(400, `Invalid GitHub repository "${raw}": expected owner/repo.`);
        }
        const slug = `${parsed.owner}/${parsed.repo}`;
        normalized.push({ repoKind: 'github', githubRepo: slug, baseBranch });
      } else {
        const rawPath = entry.localPath?.trim() ?? '';
        if (rawPath === '') {
          throw new HttpError(400, 'Local repository requires an absolute folder path.');
        }
        try {
          const target = await validateLocalProjectTarget(
            db,
            row.teamId,
            entry.localMachineId,
            rawPath,
            localRoots,
          );
          normalized.push({
            repoKind: 'local',
            localPath: target.localPath,
            localMachineId: target.localMachineId,
            baseBranch,
          });
        } catch (error) {
          if (error instanceof HttpError) {
            const clean = error.message
              .replace(/^invalid body at localPath:\s*/i, '')
              .replace(/^invalid body at localMachineId:\s*/i, '');
            throw new HttpError(error.status, `Repository not reachable: ${clean}`, error.reason);
          }
          throw error;
        }
      }
    }
    const duplicate = findDuplicateProjectRepository(normalized);
    if (duplicate !== null) {
      throw new HttpError(
        400,
        `Duplicate repository: ${projectRepositoryLabel(duplicate)} is already in this project.`,
      );
    }
    for (const entry of normalized) {
      if (entry.repoKind !== 'github' || !entry.githubRepo) continue;
      try {
        const binding = await assertGithubRepoReachable(deps, row.teamId, entry.githubRepo);
        bindingPin = binding.pin;
      } catch (error) {
        if (error instanceof HttpError) {
          const clean = error.message.replace(/^invalid body at githubRepo:\s*/i, '');
          throw new HttpError(
            error.status,
            clean.startsWith('repository not reachable:')
              ? `Repository not reachable:${clean.slice('repository not reachable:'.length)}`
              : clean,
            error.reason,
          );
        }
        throw error;
      }
    }
    const primary = normalized[0];
    const nextRepoKind = primary?.repoKind ?? null;
    const description =
      body.description !== undefined
        ? body.description !== null && body.description.trim() !== ''
          ? body.description
          : null
        : undefined;
    const nextName = name ?? row.name;
    const repoValues = {
      name: nextName,
      group: body.group !== undefined ? body.group : row.group,
      evidenceStore: body.evidenceStore ?? row.evidenceStore,
      repositories: normalized,
      repoKind: nextRepoKind,
      githubRepo: primary?.repoKind === 'github' ? (primary.githubRepo ?? null) : null,
      localPath: primary?.repoKind === 'local' ? (primary.localPath ?? null) : null,
      localMachineId: primary?.repoKind === 'local' ? (primary.localMachineId ?? null) : null,
      preferredMachineId: nextPreferredMachineId,
      baseBranch: primary ? (primary.baseBranch ?? null) : null,
      description: description !== undefined ? description : row.description,
      instructions:
        body.instructions === undefined
          ? row.instructions
          : body.instructions === null || body.instructions.trim() === ''
            ? null
            : dedupeInstructionLines(body.instructions),
      shipInstruction:
        body.shipInstruction === undefined
          ? row.shipInstruction
          : body.shipInstruction === null || body.shipInstruction.trim() === ''
            ? null
            : body.shipInstruction,
      maxConcurrent: body.maxConcurrent !== undefined ? body.maxConcurrent : row.maxConcurrent,
      autonomy:
        body.landingMode !== undefined || body.proactivity !== undefined
          ? {
              ...(row.autonomy ?? {}),
              ...(body.landingMode !== undefined ? { landingMode: body.landingMode } : {}),
              ...(body.proactivity !== undefined ? { proactivity: body.proactivity } : {}),
            }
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
        assertProjectWritable(tx, row.teamId, row.id);
        assertProjectGithubBindingCurrent(tx, row.teamId, bindingPin, pairedDeviceId);
        if (row.repoKind !== null && nextRepoKind !== row.repoKind) assertNoRunningWork(tx, id);
        tx.update(project).set(repoValues).where(eq(project.id, id)).run();
      },
      { behavior: 'immediate' },
    );
    if (name !== undefined && name !== row.name) {
      insertProjectNote(deps, id, projectRenamedNote({ from: row.name, to: nextName }));
    }
    const updated = db.select().from(project).where(eq(project.id, id)).get();
    if (updated === undefined) throw new Error(`project ${id} missing after update`);
    if (
      body.instructions !== undefined &&
      updated.instructions !== null &&
      deps.dataDir !== undefined
    ) {
      dedupeProjectMemoryAgainstInstructions(
        { db: deps.db, dataDir: deps.dataDir },
        { teamId: updated.teamId, projectId: updated.id },
        updated.instructions,
      );
    }
    return updated;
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
  const nextBaseBranch = body.baseBranch !== undefined ? body.baseBranch : row.baseBranch;
  const existingRepos = repositoriesOfProjectRow(row) ?? [];
  const nextRepositories: ProjectRepository[] | null =
    nextRepoKind === 'github' && nextGithubRepo !== null
      ? [
          { repoKind: 'github', githubRepo: nextGithubRepo, baseBranch: nextBaseBranch },
          ...existingRepos.slice(1),
        ]
      : nextRepoKind === 'local' && nextLocalPath !== null
        ? [
            {
              repoKind: 'local',
              localPath: nextLocalPath,
              localMachineId: nextLocalMachineId,
              baseBranch: nextBaseBranch,
            },
            ...existingRepos.slice(1),
          ]
        : row.repositories;
  const values = {
    name: nextName,
    group: body.group !== undefined ? body.group : row.group,
    evidenceStore: body.evidenceStore ?? row.evidenceStore,
    repoKind: nextRepoKind,
    githubRepo: nextGithubRepo,
    localPath: nextLocalPath,
    localMachineId: nextLocalMachineId,
    preferredMachineId: nextPreferredMachineId,
    repositories: nextRepositories,
    description: nextDescription,
    instructions:
      body.instructions === undefined
        ? row.instructions
        : body.instructions === null || body.instructions.trim() === ''
          ? null
          : dedupeInstructionLines(body.instructions),
    shipInstruction:
      body.shipInstruction === undefined
        ? row.shipInstruction
        : body.shipInstruction === null || body.shipInstruction.trim() === ''
          ? null
          : body.shipInstruction,
    maxConcurrent: body.maxConcurrent !== undefined ? body.maxConcurrent : row.maxConcurrent,
    baseBranch: nextBaseBranch,
    autonomy:
      body.landingMode !== undefined || body.proactivity !== undefined
        ? {
            ...(row.autonomy ?? {}),
            ...(body.landingMode !== undefined ? { landingMode: body.landingMode } : {}),
            ...(body.proactivity !== undefined ? { proactivity: body.proactivity } : {}),
          }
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
      assertProjectWritable(tx, row.teamId, row.id);
      assertProjectGithubBindingCurrent(tx, row.teamId, bindingPin, pairedDeviceId);

      if (conversion !== undefined && row.repoKind !== null) assertNoRunningWork(tx, id);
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
  if (
    body.instructions !== undefined &&
    updated.instructions !== null &&
    deps.dataDir !== undefined
  ) {
    dedupeProjectMemoryAgainstInstructions(
      { db: deps.db, dataDir: deps.dataDir },
      { teamId: updated.teamId, projectId: updated.id },
      updated.instructions,
    );
  }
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
