import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { supportsSubagentsForRole } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  canonicalHarnessWireModel,
  DISPATCH_REJECT_CODES,
  gitReceiptDelivered,
  gitReceiptOfEpoch,
  type HarnessRuntime,
  type HelperPolicy,
  type InputOrigin,
  isFastModeServiceTier,
  type MachineOarWorkerEvent,
  machineOarWorkerEventSchema,
  NEEDS_OWNER_LABEL,
  type OarWorkerAdditionalWorkspace,
  type OarWorkerShipSpec,
  type OarWorkerWorkspace,
  type ProjectRepository,
  parseGithubRepoInput,
  projectMergeConfigSchema,
  projectRepositoryKey,
  projectRepositorySlug,
  type RequiredCapabilities,
  resolveDefaultBranch,
  type ServiceTier,
  selectTaskRepositories,
  type TopModel,
  taskBranchForSession,
  thinkingLevelSchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { skillState } from '../../db/schema/machines.js';
import { attachment, machine, project, session, team, todo } from '../../db/schema.js';
import { scanLocalSkills } from '../../integrations/skills.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { machineRowDisplayName } from '../../machines/machine-display.js';
import {
  attachmentIdsInUserText,
  normalizeAttachmentIdRef,
} from '../../runtime/conversations/attachment-authorization.js';
import { resolveCommitIdentity } from '../../state/projects/commit-identity.js';
import {
  githubCloneUrl,
  projectRepoRef,
  readLocalCheckoutOriginUrl,
  repositoriesOfProjectRow,
} from '../../state/projects/git.js';
import { DEFAULT_HELPER_POLICY } from './hierarchical-workers.js';
import { buildLazySkillsIndexBlock } from './lazy-skills-index.js';
import { buildOarAppendSystemPrompt } from './oar-control-plane-hooks.js';
import type { OarStreamStore } from './oar-stream-store.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';

import { projectFolderRunner } from './project-folder-runner.js';
import {
  resolveWorkerRoute,
  workerDispatchEnv,
  workerDispatchSecretNames,
} from './worker-dispatch-routing.js';
import {
  type FullMachineRow,
  isRunnerEligibleForDispatch,
  runningWorkerCountsByMachine,
  tryWorkerDispatchRunner,
  type WorkerRunnerSelectionOptions,
  type WorkerRunnerSelectionResult,
  workspaceUnreachableError,
} from './worker-dispatch-runner-selection.js';

function charCount(text: string): number {
  return Array.from(text).length;
}

export function grantWorkerAttachments(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId'> & {
    store: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'>;
  },
  sessionId: string,
  opts: { texts?: readonly string[]; attachmentIds?: readonly string[]; verify?: boolean },
): void {
  const found = new Set<string>();
  for (const text of opts.texts ?? []) {
    for (const id of attachmentIdsInUserText(text, deps.teamId)) found.add(id);
  }
  for (const raw of opts.attachmentIds ?? []) {
    const id = normalizeAttachmentIdRef(raw);
    if (id) found.add(id);
  }
  if (found.size === 0) return;

  const existing = deps.store.readSessionMetadata(sessionId);
  const granted = new Set(existing?.grantedAttachmentIds ?? []);
  let changed = false;
  for (const id of found) {
    if (granted.has(id)) continue;
    if (opts.verify) {
      const row = deps.db
        .select({ id: attachment.id })
        .from(attachment)
        .where(and(eq(attachment.id, id), eq(attachment.teamId, deps.teamId)))
        .get();
      if (row === undefined) continue;
    }
    granted.add(id);
    changed = true;
  }
  if (!changed) return;
  deps.store.writeSessionMetadata(sessionId, {
    ...(existing ?? {}),
    grantedAttachmentIds: [...granted],
  });
}

export function preserveContinuationPrompt(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  sessionId: string,
  prompt: string | undefined,
): void {
  if (prompt === undefined) return;
  const latestMeta = deps.store.readSessionMetadata(sessionId);
  if (latestMeta !== null) deps.store.writeSessionMetadata(sessionId, { ...latestMeta, prompt });
}

function recordDispatchMetadata(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store' | 'logger'>,
  input: {
    sessionId: string;
    prompt: string;
    workspace?: OarWorkerWorkspace | undefined;
    projectFolder?: string | undefined;
    additionalWorkspaces?: readonly OarWorkerAdditionalWorkspace[] | undefined;
    projectId: string | null;
    model?: string | undefined;
    modelChoice?:
      | { provider: string; modelId: string; thinkingLevel: string | null }
      | null
      | undefined;
    serviceTier?: ServiceTier | undefined;
    accountId?: string | undefined;
    helperPolicy: HelperPolicy;
    appendSystemPrompt: string | null;
    memoryIds: readonly string[];
    memoriesOmitted: number;
  },
): void {
  const projectRow =
    input.projectId === null
      ? undefined
      : deps.db
          .select({ name: project.name, instructions: project.instructions })
          .from(project)
          .where(eq(project.id, input.projectId))
          .get();
  const instructions = projectRow?.instructions ?? null;
  try {
    const existing = deps.store.readSessionMetadata(input.sessionId);
    deps.store.writeSessionMetadata(input.sessionId, {
      ...(existing?.grantedAttachmentIds !== undefined
        ? { grantedAttachmentIds: existing.grantedAttachmentIds }
        : {}),
      ...(existing?.announcedAttachmentIds !== undefined
        ? { announcedAttachmentIds: existing.announcedAttachmentIds }
        : {}),
      ...(existing?.ownerInputs !== undefined ? { ownerInputs: existing.ownerInputs } : {}),
      ...(existing?.pendingShip !== undefined ? { pendingShip: existing.pendingShip } : {}),
      ...(() => {
        if (input.modelChoice !== undefined) {
          if (input.modelChoice === null) return { modelChoice: null };
          const tl =
            input.modelChoice.thinkingLevel === null
              ? null
              : (thinkingLevelSchema.safeParse(input.modelChoice.thinkingLevel).data ?? null);
          const choice: TopModel = {
            provider: input.modelChoice.provider,
            modelId: input.modelChoice.modelId,
            thinkingLevel: tl,
          };
          return { modelChoice: choice };
        }
        return existing?.modelChoice !== undefined ? { modelChoice: existing.modelChoice } : {};
      })(),
      prompt: input.prompt,
      ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      ...(input.projectFolder !== undefined ? { projectFolder: input.projectFolder } : {}),
      ...(input.additionalWorkspaces !== undefined && input.additionalWorkspaces.length > 0
        ? { additionalWorkspaces: [...input.additionalWorkspaces] }
        : existing?.additionalWorkspaces !== undefined
          ? { additionalWorkspaces: existing.additionalWorkspaces }
          : {}),
      projectId: input.projectId,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.serviceTier !== undefined
        ? { serviceTier: input.serviceTier, fastMode: isFastModeServiceTier(input.serviceTier) }
        : {}),
      ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
      helperPolicy: input.helperPolicy,
      appendSystemPrompt:
        input.appendSystemPrompt === null
          ? null
          : {
              present: true,
              chars: charCount(input.appendSystemPrompt),
              sha256: createHash('sha256').update(input.appendSystemPrompt).digest('hex'),
              memoryIds: [...input.memoryIds],
              memoriesOmitted: input.memoriesOmitted,
            },
      projectInstructions:
        projectRow === undefined
          ? null
          : {
              source: 'project.instructions',
              present: (instructions ?? '').trim() !== '',
              chars: charCount(instructions ?? ''),
              name: projectRow.name,
            },
    });
  } catch (error) {
    deps.logger?.warn(
      { component: 'oar-worker-dispatch', event: 'dispatch_metadata_failed', err: error },
      'OAR worker dispatch metadata was not recorded',
    );
  }
}

const UI_PROTOTYPE_PROMPT_RE =
  /html|prototype|mockup|wireframe|原型|交互页|线框|布局方案|方案对比/i;
const UI_PROTOTYPE_WORKER_NOTE = [
  'When delivering a standalone self-contained HTML prototype via `attach_file`, size it for a ~1000px full-bleed canvas with ~48px top-right clearance for the floating expand control.',
  `If the prototype presents options or awaits owner sign-off before coding, call \`ask_user\` right after \`attach_file\` (or end your reply with \`${NEEDS_OWNER_LABEL}: <decision needed>\`) so the task stays waiting for the owner instead of being marked finished.`,
].join(' ');

function usableLocalPath(path: string | null | undefined): string | undefined {
  if (path === null || path === undefined) return undefined;
  const trimmed = path.trim();
  return trimmed === '' || posix.resolve(trimmed) === '/' ? undefined : path;
}

export type OarWorkerPlacement =
  | { kind: 'repo-worktree'; workspace: OarWorkerWorkspace }
  | { kind: 'scratch'; projectFolder?: string };

function resolveFreshProjectPlacement(
  db: Db,
  projectId: string,
  sessionId?: string | null,
): OarWorkerPlacement {
  const projectRow = db.select().from(project).where(eq(project.id, projectId)).get();
  if (projectRow === undefined || projectRow.repoKind === 'hosted') return { kind: 'scratch' };
  if (projectRow.repoKind === null) return { kind: 'scratch', projectFolder: projectId };
  const repo = projectRepoRef(projectRow, '');
  const baseBranch = projectRow.baseBranch?.trim() ? projectRow.baseBranch.trim() : null;
  const branch =
    sessionId != null
      ? taskBranchForSession(
          sessionId,
          db
            .select({ branchPrefix: team.gitBranchPrefix })
            .from(team)
            .where(eq(team.id, projectRow.teamId))
            .get()?.branchPrefix,
        )
      : undefined;
  if (projectRow.repoKind === 'local') {
    const localPath = repo?.kind === 'local' ? usableLocalPath(repo.cloneUrl) : undefined;
    if (localPath === undefined) {
      throw new HttpError(
        409,
        `Project "${projectRow.name}" has no usable local repository path; refusing to run in a scratch folder.`,
        'project_repo_unusable',
      );
    }
    const { landingMode } = projectMergeConfigSchema.parse(projectRow.autonomy ?? {});
    return {
      kind: 'repo-worktree',
      workspace: {
        repoKind: 'local',
        projectId,
        localPath,
        baseBranch,
        ...(landingMode !== 'branch' ? { landingMode } : {}),
        ...(branch !== undefined ? { branch } : {}),
      },
    };
  }
  if (projectRow.repoKind === 'github') {
    if (repo?.kind !== 'github') {
      throw new HttpError(
        409,
        `Project "${projectRow.name}" has no usable GitHub repository configured; refusing to run in a scratch folder.`,
        'project_repo_unusable',
      );
    }
    const { landingMode } = projectMergeConfigSchema.parse(projectRow.autonomy ?? {});
    return {
      kind: 'repo-worktree',
      workspace: {
        repoKind: 'github',
        projectId,
        cloneUrl: repo.cloneUrl,
        baseBranch,
        ...(landingMode !== 'branch' ? { landingMode } : {}),
        ...(branch !== undefined ? { branch } : {}),
      },
    };
  }
  return { kind: 'scratch' };
}

export function resolveOarWorkerPlacement(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  input: {
    sessionId: string;
    projectId: string | null;
  },
): OarWorkerPlacement {
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  if (metadata?.workspace !== undefined) {
    return { kind: 'repo-worktree', workspace: metadata.workspace };
  }
  if (metadata?.prompt !== undefined) {
    const { projectFolder } = metadata;
    return { kind: 'scratch', ...(projectFolder !== undefined ? { projectFolder } : {}) };
  }
  if (input.projectId !== null) {
    return resolveFreshProjectPlacement(deps.db, input.projectId, input.sessionId);
  }
  return { kind: 'scratch' };
}

export function buildOarWorkerEventPlan(
  deps: Pick<
    OarWorkerDispatchDeps,
    'db' | 'store' | 'secretBox' | 'dataDir' | 'logger' | 'githubAppIdentity'
  >,
  input: {
    sessionId: string;
    runtime: MachineOarWorkerEvent['runtime'];
    runEpoch: number;
    clientMessageId: string;
    prompt: string;
    promptOrigin?: InputOrigin | undefined;
    projectId: string | null;
    runner: { id: string; name: string } | null;
    model?: string | undefined;
    modelChoice?:
      | { provider: string; modelId: string; thinkingLevel: string | null }
      | null
      | undefined;
    effort?: string | undefined;
    serviceTier?: ServiceTier | undefined;
    accountId?: string | null | undefined;
    ship?: OarWorkerShipSpec | undefined;
    helperPolicy?: HelperPolicy | undefined;
    resumesTurn?: boolean | undefined;
  },
): { event: MachineOarWorkerEvent; recordMetadata: () => void } {
  const row = deps.db
    .select({ teamId: session.teamId, kind: session.kind, runtime: session.runtime })
    .from(session)
    .where(eq(session.id, input.sessionId))
    .get();
  if (row === undefined) throw notFound(`OAR session ${input.sessionId}`);
  const taskTitle =
    deps.db
      .select({ title: todo.title })
      .from(todo)
      .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, row.teamId)))
      .get()?.title ?? undefined;
  const existingMeta = deps.store.readSessionMetadata(input.sessionId);
  const sameRuntime = row.runtime === input.runtime;
  const preservedAccountId =
    input.accountId === null
      ? undefined
      : (input.accountId ?? (sameRuntime ? existingMeta?.accountId : undefined));
  const resolvedRaw =
    input.model !== undefined || input.effort !== undefined || input.accountId !== undefined
      ? {
          model: input.model ?? (sameRuntime ? existingMeta?.model : undefined),
          effort: input.effort,
          accountId: preservedAccountId,
        }
      : existingMeta?.model !== undefined ||
          existingMeta?.accountId !== undefined ||
          existingMeta?.prompt !== undefined
        ? {
            model: sameRuntime ? existingMeta.model : undefined,
            effort: undefined,
            accountId: preservedAccountId,
          }
        : resolveWorkerRoute(deps.db, row.teamId, input.runtime);
  const effectiveServiceTier = input.serviceTier ?? existingMeta?.serviceTier;
  const resolved = {
    ...resolvedRaw,
    ...(resolvedRaw.model !== undefined
      ? { model: canonicalHarnessWireModel(input.runtime, resolvedRaw.model) }
      : {}),
  };
  const placement = workspaceOnRunner(deps, {
    sessionId: input.sessionId,
    projectId: input.projectId,
    runnerId: input.runner?.id ?? null,
  });
  if (placement === 'unreachable') throw workspaceUnreachableError(input.runner);
  const projectId = input.projectId;
  const effectiveHelperPolicy: HelperPolicy = supportsSubagentsForRole(row.kind)
    ? (input.helperPolicy ?? existingMeta?.helperPolicy ?? DEFAULT_HELPER_POLICY)
    : 'none';
  const promptContext = buildOarAppendSystemPrompt(deps.db, {
    teamId: row.teamId,
    agentId: null,
    projectId,
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    helperPolicy: effectiveHelperPolicy,
  });
  const skillsDir = deps.dataDir ? join(deps.dataDir, 'skills') : null;
  const localSkills = skillsDir && existsSync(skillsDir) ? scanLocalSkills(skillsDir) : [];
  const stateRows = deps.db.select().from(skillState).all();
  const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
  const enabledSkills = localSkills.filter(
    (sk: { id: string; name: string; description?: string | null }) => {
      const st = stateById.get(sk.id);
      return !st?.archivedAt && (st?.enabled ?? true);
    },
  );
  const lazySkillsBlock = buildLazySkillsIndexBlock(enabledSkills);
  const baseAppendPrompt =
    [promptContext.appendSystemPrompt, lazySkillsBlock]
      .filter((part): part is string => Boolean(part?.trim()))
      .join('\n\n') || null;
  const appendSystemPrompt = UI_PROTOTYPE_PROMPT_RE.test(input.prompt)
    ? baseAppendPrompt === null
      ? UI_PROTOTYPE_WORKER_NOTE
      : `${baseAppendPrompt}\n\n${UI_PROTOTYPE_WORKER_NOTE}`
    : baseAppendPrompt;
  const grantedEnv = workerDispatchEnv(deps.db, deps.secretBox, row.teamId, projectId);
  const env =
    grantedEnv === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(grantedEnv).filter(
            ([key]) => key !== 'PI_CODING_AGENT_DIR' && key !== 'OAR_PI_AGENT_DIR',
          ),
        );
  const workspace = placement.kind === 'repo-worktree' ? placement.workspace : undefined;
  const projectFolder = placement.kind === 'scratch' ? placement.projectFolder : undefined;
  const additionalWorkspaces = resolveAdditionalWorkspacesForRunner(deps, {
    sessionId: input.sessionId,
    projectId,
    runnerId: input.runner?.id ?? null,
    primaryWorkspace: workspace,
    taskText: [taskTitle ?? '', input.prompt].filter(Boolean).join('\n'),
  });
  const event = machineOarWorkerEventSchema.parse({
    type: 'oar.worker',
    sessionId: input.sessionId,
    runtime: input.runtime,
    prompt: input.prompt,
    ...(input.promptOrigin !== undefined ? { promptOrigin: input.promptOrigin } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(projectFolder !== undefined ? { projectFolder } : {}),
    ...(additionalWorkspaces.length > 0 ? { additionalWorkspaces } : {}),
    runEpoch: input.runEpoch,
    clientMessageId: input.clientMessageId,
    ...(appendSystemPrompt !== null ? { appendSystemPrompt } : {}),
    ...(env !== undefined ? { env } : {}),
    secretNames: workerDispatchSecretNames(deps.db, row.teamId, projectId),
    ...(resolved.model !== undefined ? { model: resolved.model } : {}),
    ...(input.resumesTurn === true ? { resumesTurn: true } : {}),
    ...(resolved.effort !== undefined ? { effort: resolved.effort } : {}),
    ...(effectiveServiceTier !== undefined ? { serviceTier: effectiveServiceTier } : {}),
    ...(resolved.accountId !== undefined ? { accountId: resolved.accountId } : {}),
    commitIdentity: resolveCommitIdentity(deps, row.teamId),
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    ...(input.ship !== undefined ? { ship: input.ship } : {}),
    helperPolicy: effectiveHelperPolicy,
  });
  return {
    event,
    recordMetadata: () => {
      recordDispatchMetadata(deps, {
        sessionId: input.sessionId,
        prompt: input.prompt,
        ...(workspace !== undefined ? { workspace } : {}),
        ...(projectFolder !== undefined ? { projectFolder } : {}),
        ...(additionalWorkspaces.length > 0 ? { additionalWorkspaces } : {}),
        projectId,
        model: resolved.model,
        ...(input.modelChoice !== undefined ? { modelChoice: input.modelChoice } : {}),
        ...(effectiveServiceTier !== undefined ? { serviceTier: effectiveServiceTier } : {}),
        accountId: resolved.accountId,
        helperPolicy: effectiveHelperPolicy,
        appendSystemPrompt,
        memoryIds: promptContext.memoryIds,
        memoriesOmitted: promptContext.memoriesOmitted,
      });
    },
  };
}

function uniqueRepoSlugs(repos: readonly ProjectRepository[]): string[] {
  const used = new Map<string, number>();
  return repos.map((repo) => {
    const base = projectRepositorySlug(repo);
    const seen = used.get(base) ?? 0;
    used.set(base, seen + 1);
    return seen === 0 ? base : `${base}-${seen + 1}`;
  });
}

function resolveAdditionalWorkspacesForRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  input: {
    sessionId: string;
    projectId: string | null;
    runnerId: string | null;
    primaryWorkspace: OarWorkerWorkspace | undefined;
    taskText: string;
  },
): OarWorkerAdditionalWorkspace[] {
  const { primaryWorkspace } = input;
  if (primaryWorkspace === undefined || input.projectId === null) return [];
  const existing = deps.store.readSessionMetadata(input.sessionId)?.additionalWorkspaces;
  if (existing !== undefined && existing.length > 0) return [...existing];
  const projectRow = deps.db.select().from(project).where(eq(project.id, input.projectId)).get();
  if (projectRow === undefined) return [];
  const allRepos = repositoriesOfProjectRow(projectRow);
  if (allRepos === undefined || allRepos.length < 2) return [];
  const selected = selectTaskRepositories(allRepos, input.taskText);
  if (selected === null || selected.secondary.length === 0) return [];
  const primaryBranch = primaryWorkspace.branch ?? taskBranchForSession(input.sessionId);
  const { landingMode } = projectMergeConfigSchema.parse(projectRow.autonomy ?? {});
  const slugs = uniqueRepoSlugs(selected.secondary);
  const resolved: OarWorkerAdditionalWorkspace[] = [];
  for (const [index, repo] of selected.secondary.entries()) {
    const slug = slugs[index] ?? `repo-${index + 1}`;
    const repoKey = projectRepositoryKey(repo);
    const branch = `${primaryBranch}-${slug}`;
    const baseBranch = repo.baseBranch?.trim()
      ? repo.baseBranch.trim()
      : resolveDefaultBranch(null);
    if (repo.repoKind === 'github') {
      const ref = repo.githubRepo ? parseGithubRepoInput(repo.githubRepo) : null;
      if (ref === null) continue;
      resolved.push({
        repoKind: 'github',
        projectId: input.projectId,
        cloneUrl: githubCloneUrl(ref),
        baseBranch: repo.baseBranch?.trim() ? repo.baseBranch.trim() : null,
        ...(landingMode !== 'branch' ? { landingMode } : {}),
        branch,
        repoKey,
        slug,
      });
      continue;
    }
    const localPath = usableLocalPath(repo.localPath);
    if (localPath === undefined) continue;
    const holder = repo.localMachineId ?? null;
    if (input.runnerId !== null && holder !== null && holder !== input.runnerId) {
      const rawOriginUrl = readLocalCheckoutOriginUrl(localPath);
      if (rawOriginUrl === null) continue;
      const parsedGithub = parseGithubRepoInput(rawOriginUrl);
      const cloneUrl = parsedGithub !== null ? githubCloneUrl(parsedGithub) : rawOriginUrl;
      resolved.push({
        repoKind: 'github',
        projectId: input.projectId,
        cloneUrl,
        baseBranch: baseBranch === 'main' ? (repo.baseBranch ?? null) : baseBranch,
        ...(landingMode !== 'branch' ? { landingMode } : {}),
        branch,
        repoKey,
        slug,
      });
      continue;
    }
    resolved.push({
      repoKind: 'local',
      projectId: input.projectId,
      localPath,
      baseBranch: repo.baseBranch?.trim() ? repo.baseBranch.trim() : null,
      ...(landingMode !== 'branch' ? { landingMode } : {}),
      branch,
      repoKey,
      slug,
    });
  }
  return resolved;
}

export function buildOarWorkerEvent(
  deps: Pick<
    OarWorkerDispatchDeps,
    'db' | 'store' | 'secretBox' | 'dataDir' | 'logger' | 'githubAppIdentity'
  >,
  input: {
    sessionId: string;
    runtime: MachineOarWorkerEvent['runtime'];
    runEpoch: number;
    clientMessageId: string;
    prompt: string;
    promptOrigin?: InputOrigin | undefined;
    projectId: string | null;
    runner: { id: string; name: string } | null;
    model?: string | undefined;
    modelChoice?:
      | { provider: string; modelId: string; thinkingLevel: string | null }
      | null
      | undefined;
    effort?: string | undefined;
    serviceTier?: ServiceTier | undefined;
    accountId?: string | undefined;
    ship?: OarWorkerShipSpec | undefined;
    helperPolicy?: HelperPolicy | undefined;
  },
): MachineOarWorkerEvent {
  const plan = buildOarWorkerEventPlan(deps, input);
  plan.recordMetadata();
  return plan.event;
}

export function workspaceOnRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  input: { sessionId: string | null; projectId: string | null; runnerId: string | null },
): OarWorkerPlacement | 'unreachable' {
  const placement =
    input.sessionId !== null
      ? resolveOarWorkerPlacement(deps, { sessionId: input.sessionId, projectId: input.projectId })
      : input.projectId !== null
        ? resolveFreshProjectPlacement(deps.db, input.projectId)
        : ({ kind: 'scratch' } as const);
  if (placement.kind !== 'repo-worktree' || placement.workspace.repoKind !== 'local') {
    return placement;
  }
  const { workspace } = placement;
  const holder = deps.db
    .select({ localMachineId: project.localMachineId })
    .from(project)
    .where(eq(project.id, workspace.projectId))
    .get()?.localMachineId;
  if (input.runnerId === null || holder === null || holder === undefined) return placement;
  if (holder === input.runnerId) return placement;
  const rawOriginUrl = readLocalCheckoutOriginUrl(workspace.localPath);
  if (rawOriginUrl === null) return 'unreachable';
  const parsedGithub = parseGithubRepoInput(rawOriginUrl);
  const cloneUrl = parsedGithub !== null ? githubCloneUrl(parsedGithub) : rawOriginUrl;
  return {
    kind: 'repo-worktree',
    workspace: {
      repoKind: 'github',
      projectId: workspace.projectId,
      cloneUrl,
      baseBranch: workspace.baseBranch ?? null,
      ...(workspace.landingMode !== undefined ? { landingMode: workspace.landingMode } : {}),
      ...(workspace.branch !== undefined ? { branch: workspace.branch } : {}),
    },
  };
}

export function sessionWorkspaceOnRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  row: { id: string; machineId: string | null; runEpoch: number },
  projectId: string | null,
  runnerId: string,
): OarWorkerPlacement | 'unreachable' {
  const placement = workspaceOnRunner(deps, { sessionId: row.id, projectId, runnerId });
  if (placement === 'unreachable' || runnerId === row.machineId) return placement;
  if (placement.kind === 'repo-worktree' && placement.workspace.repoKind === 'local') {
    const holder = deps.db
      .select({ localMachineId: project.localMachineId })
      .from(project)
      .where(eq(project.id, placement.workspace.projectId))
      .get()?.localMachineId;
    if (holder !== runnerId) {
      if (holder !== null && holder !== undefined) return 'unreachable';
      const runnerKind = deps.db
        .select({ kind: machine.kind })
        .from(machine)
        .where(eq(machine.id, runnerId))
        .get()?.kind;
      if (runnerKind !== 'local') return 'unreachable';
    }
  }
  const records = deps.store.readAll(row.id);
  if (!records.some((record) => record.kind === 'assistant' || record.kind === 'tool')) {
    return placement;
  }
  if (placement.kind !== 'repo-worktree') return 'unreachable';
  const receipt = gitReceiptOfEpoch(records, row.runEpoch);
  return receipt !== null && gitReceiptDelivered(receipt) ? placement : 'unreachable';
}

export function runnerRef(db: Db, machineId: string): { id: string; name: string } {
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  return { id: machineId, name: row === undefined ? machineId : machineRowDisplayName(row) };
}

export async function resolveLocalProjectDispatchTarget(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store' | 'machineHub' | 'teamId'>,
  input: {
    projectId: string | null;
    requestedMachineId: string | undefined;
    runtime: HarnessRuntime;
    explicitAccountId?: string | undefined;
    model?: string | undefined;
    requiredCapabilities?: RequiredCapabilities | null | undefined;
  },
): Promise<{
  runner: FullMachineRow | null;
  rateLimited?: { vendor: AccountVendor | null; limitedUntil: number | null } | undefined;
}> {
  const runnerOptions: WorkerRunnerSelectionOptions = {
    runtime: input.runtime,
    ...(input.explicitAccountId !== undefined
      ? { explicitAccountId: input.explicitAccountId }
      : {}),
    model: input.model,
    requiredCapabilities: input.requiredCapabilities,
    projectId: input.projectId,
  };
  const unwrapSelection = (selection: WorkerRunnerSelectionResult) => {
    if (selection.kind === 'selected') return { runner: selection.runner };
    if (selection.kind === 'rate_limited') {
      return {
        runner: null,
        rateLimited: { vendor: selection.vendor, limitedUntil: selection.limitedUntil },
      };
    }
    return { runner: null };
  };
  if (input.projectId === null) {
    return unwrapSelection(tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions));
  }
  const freshPlacement = resolveFreshProjectPlacement(deps.db, input.projectId);
  if (
    freshPlacement.kind === 'scratch' &&
    freshPlacement.projectFolder !== undefined &&
    input.requestedMachineId === undefined
  ) {
    const holder = projectFolderRunner(deps, input.projectId, runnerOptions);
    if (holder !== null) return unwrapSelection(holder);
  }
  const projectRow = deps.db.select().from(project).where(eq(project.id, input.projectId)).get();
  if (
    projectRow === undefined ||
    projectRow.repoKind !== 'local' ||
    freshPlacement.kind !== 'repo-worktree' ||
    freshPlacement.workspace.repoKind !== 'local'
  ) {
    return unwrapSelection(tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions));
  }

  if (projectRow.localMachineId === null) {
    if (input.requestedMachineId !== undefined) {
      return unwrapSelection(
        tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions),
      );
    }
    const localRunner = deps.db
      .select()
      .from(machine)
      .where(
        and(eq(machine.teamId, deps.teamId), eq(machine.kind, 'local'), isNull(machine.retiredAt)),
      )
      .all()
      .find(
        (row) => row.acceptsAutoDispatch && isRunnerEligibleForDispatch(deps, row, runnerOptions),
      );
    if (localRunner !== undefined) {
      return { runner: localRunner };
    }
    throw new HttpError(
      409,
      `local project "${projectRow.name}" has no runner bound; pick which runner holds this project in project settings`,
      'project-local-machine-unset',
    );
  }

  const ownerMachineId = projectRow.localMachineId;
  const ownerRow = deps.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.id, ownerMachineId),
        eq(machine.teamId, deps.teamId),
        isNull(machine.retiredAt),
      ),
    )
    .get();
  const ownerName = ownerRow?.name ?? ownerMachineId;

  let selection: WorkerRunnerSelectionResult;
  if (input.requestedMachineId === undefined) {
    if (
      ownerRow?.acceptsAutoDispatch &&
      isRunnerEligibleForDispatch(deps, ownerRow, runnerOptions)
    ) {
      const counts = runningWorkerCountsByMachine(deps.db, deps.teamId);
      if ((counts.get(ownerRow.id) ?? 0) === 0) return { runner: ownerRow };
      const projectId = input.projectId;
      const leastBusy = tryWorkerDispatchRunner(deps, undefined, {
        ...runnerOptions,
        tieBreakMachineId: ownerRow.id,
        placesWorkspace: (runner) =>
          workspaceOnRunner(deps, { sessionId: null, projectId, runnerId: runner.id }) !==
          'unreachable',
      });
      return { runner: leastBusy.kind === 'selected' ? leastBusy.runner : ownerRow };
    }
    selection = tryWorkerDispatchRunner(deps, undefined, runnerOptions);
  } else {
    selection = tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions);
  }

  if (selection.kind !== 'selected') {
    return unwrapSelection(selection);
  }
  const runner = selection.runner;
  if (runner.id === ownerMachineId) {
    return { runner };
  }

  if (
    workspaceOnRunner(deps, {
      sessionId: null,
      projectId: input.projectId,
      runnerId: runner.id,
    }) !== 'unreachable'
  ) {
    return { runner };
  }

  if (
    input.requestedMachineId === undefined &&
    ownerRow !== undefined &&
    ownerRow.online &&
    deps.machineHub.isConnected(ownerRow.id)
  ) {
    const ownerSelection = tryWorkerDispatchRunner(deps, ownerMachineId, runnerOptions);
    if (ownerSelection.kind === 'rate_limited') {
      return unwrapSelection(ownerSelection);
    }
  }

  throw new HttpError(
    409,
    `Project "${projectRow.name}" is local to machine "${ownerName}" (${ownerMachineId}) and has no git origin to clone on another machine (reason: project-on-other-machine). Tell the owner that this project lives on "${ownerName}" and cannot run until "${ownerName}" is online or the repository has a git origin.`,
    DISPATCH_REJECT_CODES.projectOnOtherMachine,
    { machineId: ownerMachineId },
  );
}
