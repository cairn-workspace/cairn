import { existsSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  type CreateProjectBody,
  type PatchProjectBody,
  type ProjectModelOverrides,
  projectConvertedNote,
  projectGithubRepoRetargetedNote,
  projectLocalConvertedNote,
  projectRenamedNote,
  type SecretBox,
  uiText,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  build,
  chief,
  chiefThread,
  computerCall,
  machine,
  memoryCorrection,
  memoryEdit,
  memoryFtsMeta,
  message,
  project,
  schedule,
  secret,
  session,
  team,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { FetchLike, GithubRepoProbe } from '../../lib/github.js';
import { githubRepoReachable } from '../../lib/github.js';
import { githubAppGrantHint, isGithubAppScopedToken } from '../../lib/github-access-hint.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { CairnSourceRoots } from '../../lib/local-source.js';
import { insertMessageRow } from '../conversations/transcript.js';
import { githubAppRegistration } from '../integrations/github-app-registration.js';
import {
  assertGithubConnectionCurrent,
  connectionToken,
  type GithubConnectionPin,
  type GithubTokenDeps,
  githubConnectionPin,
  refreshingGithubFetch,
} from '../integrations/github-connection.js';
import { githubConnectionInstallUrl } from '../integrations/github-connection-device.js';
import { retireTodoDeliverables } from '../machines/machine-deliverables.js';
import { pairedDeviceExists } from '../machines/paired-devices.js';
import { moveProjectMemoriesToTeam } from '../memory/memory.js';
import { retireEntityNotifications } from '../notifications/notifications.js';
import { retireTodoPushState } from '../notifications/push.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import type { OAuthClientConfig } from '../providers/oauth.js';
import type { ConversationStreamHub } from '../system/events.js';
import { localeOfTeam } from '../system/user-locale.js';
import {
  expandHomePath,
  isGithubRepoRef,
  type RepoCtx,
  validateLocalRepoPath,
  validateRemoteLocalRepoPath,
} from './git.js';
import { dispatchHostedCleanup, enqueueHostedCleanup } from './hosted-cleanup.js';
import { assertProjectWritable } from './project-writable.js';

type ProjectRow = typeof project.$inferSelect;
export type ProjectTx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface ProjectDeps {
  db: Db;
  reposDir: string;
  dataDir?: string;
}

export interface ProjectPatchDeps {
  db: Db;
  box: SecretBox;
  githubFetch?: FetchLike;
  githubBaseFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  convHub?: ConversationStreamHub;
  skillsDir?: string;
  homeDir?: string;
  dataDir?: string;
  /**
   * Lazy workspace-root resolver: production resolves the workspace root on
   * every read and that read can fail when the workspace-root state is broken,
   * so the service must only invoke this when a github→local conversion
   * actually validates a local path — never for ordinary patches.
   */
  resolveWorkspacesDir?: () => string | undefined;
  reposDir?: string;
  attachmentsDir?: string;
  logger?: { info(obj: object, msg: string): void };
}

type ProjectReader = Pick<Db, 'all'>;

function projectRunningWork(db: ProjectReader, projectId: string): string[] {
  const rows = db.all<{ line: string }>(sql`
    select line from (
      select 'chief-thread ' || id as line, 3 as kind, id as sortKey
      from chief_thread
      where projectId = ${projectId} and activeRun is not null
      union all
      select 'autonomous-merge ' || autonomous_merge_admission.buildId || ' pending' as line,
        6 as kind, autonomous_merge_admission.buildId as sortKey
      from autonomous_merge_admission
      inner join build on build.id = autonomous_merge_admission.buildId
      inner join todo on todo.id = build.todoId
      where todo.projectId = ${projectId} and autonomous_merge_admission.state = 'pending'
      union all
      select 'oar-session ' || session.id || ' ' || session.status as line,
        4 as kind, session.id as sortKey
      from session
      left join todo on todo.latestBuildId = session.id
      where (todo.projectId = ${projectId} or session.projectId = ${projectId})
        and session.kind = 'worker'
        and session.status in (
          'opening',
          'active',
          'stopping',
          'warm_idle',
          'waiting_approval',
          'waiting_question',
          'needs_attention',
          'rate_limited',
          'parked_offline'
        )
      union all
      select 'oar-session ' || session.id || ' live-runner' as line,
        4 as kind, session.id as sortKey
      from session
      left join todo on todo.latestBuildId = session.id
      inner join machine on machine.id = session.machineId
      where (todo.projectId = ${projectId} or session.projectId = ${projectId})
        and session.kind = 'worker'
        and session.status = 'disposed'
        and machine.online = 1
    )
    order by kind, sortKey
  `);
  return [...new Set(rows.map((row) => row.line))];
}

function splitRepoRef(ref: string): { owner: string; repo: string } {
  const slash = ref.indexOf('/');
  return { owner: ref.slice(0, slash), repo: ref.slice(slash + 1) };
}

async function requireGithubRepoReachable(
  deps: GithubTokenDeps,
  token: string | null,
  owner: string,
  repo: string,
): Promise<GithubRepoProbe> {
  const probe = await githubRepoReachable(deps.githubFetch ?? fetch, token, owner, repo);
  if (!probe.reachable) {
    const suffix = isGithubAppScopedToken(token)
      ? `; ${githubAppGrantHint(owner, repo, githubConnectionInstallUrl(githubAppRegistration))}`
      : '';
    throw new HttpError(
      400,
      `invalid body at githubRepo: repository not reachable: ${owner}/${repo}${suffix}`,
    );
  }
  return probe;
}

export interface GithubBindingCheck {
  probe: GithubRepoProbe;
  pin: GithubConnectionPin;
}

export async function assertGithubRepoReachable(
  deps: GithubTokenDeps,
  teamId: string,
  ref: string,
): Promise<GithubBindingCheck> {
  const { owner, repo } = splitRepoRef(ref);
  const pin = githubConnectionPin(deps.db, teamId);
  const access = await connectionToken(deps, teamId, pin ?? undefined);
  if (pin === null || !('token' in access)) {
    throw new HttpError(409, 'connect GitHub first to bind a GitHub repository');
  }
  const scopedFetch = refreshingGithubFetch(
    deps,
    deps.githubBaseFetch ?? deps.githubFetch ?? fetch,
    pin,
  );
  const probe = await requireGithubRepoReachable(
    { ...deps, githubFetch: scopedFetch },
    access.token,
    owner,
    repo,
  );
  return { probe, pin };
}

function assertProjectGithubBindingCurrent(
  tx: ProjectTx,
  teamId: string,
  pin: GithubConnectionPin | null,
  pairedDeviceId: string | null,
): void {
  if (pin === null) return;
  if (pairedDeviceId !== null && !pairedDeviceExists(tx, pairedDeviceId)) {
    throw new HttpError(401, 'this device was revoked');
  }
  assertGithubConnectionCurrent(tx, teamId, pin);
}

function normalizeLocalMachineId(raw: string | null | undefined): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

function assertLocalMachineExists(db: Db, teamId: string, machineId: string): void {
  const owner = db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (owner === undefined) {
    throw new HttpError(400, `invalid body at localMachineId: machine "${machineId}" not found`);
  }
}

async function validateLocalProjectTarget(
  db: Db,
  teamId: string,
  rawMachineId: string | null | undefined,
  rawPath: string | null | undefined,
  roots: CairnSourceRoots,
): Promise<{ localPath: string; localMachineId: string | null }> {
  let localMachineId = normalizeLocalMachineId(rawMachineId);
  if (localMachineId !== null) {
    assertLocalMachineExists(db, teamId, localMachineId);
  } else {
    const runners = db
      .select({ id: machine.id, kind: machine.kind, online: machine.online })
      .from(machine)
      .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .all();
    const defaultMachineId =
      db.select({ id: team.defaultMachineId }).from(team).where(eq(team.id, teamId)).get()?.id ??
      null;
    const onlineDefault =
      defaultMachineId !== null
        ? runners.find((row) => row.id === defaultMachineId && row.online)
        : undefined;
    const onlineLocal = runners.find((row) => row.kind === 'local' && row.online);
    const localRunner = runners.find((row) => row.kind === 'local');
    if (onlineDefault !== undefined) {
      localMachineId = onlineDefault.id;
    } else if (onlineLocal !== undefined) {
      localMachineId = onlineLocal.id;
    } else if (localRunner !== undefined) {
      localMachineId = localRunner.id;
    } else if (runners.length > 0) {
      throw new HttpError(
        400,
        'invalid body at localMachineId: choose which runner holds this local folder',
      );
    }
  }
  const expanded = typeof rawPath === 'string' ? expandHomePath(rawPath.trim()) : '';
  const localPath =
    localMachineId !== null && expanded !== '' && !existsSync(expanded)
      ? validateRemoteLocalRepoPath(rawPath)
      : await validateLocalRepoPath(rawPath, roots);
  return { localPath, localMachineId };
}

export async function createProject(
  ctx: RepoCtx & GithubTokenDeps & CairnSourceRoots,
  input: CreateProjectBody & { teamId: string },
  pairedDeviceId: string | null = null,
): Promise<ProjectRow> {
  const kind = input.kind ?? input.repoKind;
  if (kind === 'hosted') {
    throw new HttpError(
      400,
      'invalid body at repoKind: hosted projects are read-only; new hosted projects cannot be created',
    );
  }
  let githubRepo: string | null = null;
  let bindingPin: GithubConnectionPin | null = null;
  if (kind === 'github') {
    const ref =
      typeof input.githubRepo === 'string'
        ? input.githubRepo
        : input.githubRepo
          ? `${input.githubRepo.owner}/${input.githubRepo.repo}`
          : undefined;
    if (ref === undefined || !isGithubRepoRef(ref)) {
      throw new HttpError(400, 'invalid body at githubRepo: expected "owner/repo"');
    }
    if (input.localPath != null && input.localPath.trim() !== '') {
      throw new HttpError(400, 'invalid body at localPath: not allowed for kind "github"');
    }
    const binding = await assertGithubRepoReachable(ctx, input.teamId, ref);
    bindingPin = binding.pin;
    githubRepo = ref;
  } else if (kind === 'local' && input.githubRepo !== undefined) {
    throw new HttpError(400, 'invalid body at githubRepo: not allowed for kind "local"');
  }
  const rawLocalMachineId = normalizeLocalMachineId(input.localMachineId);
  if (kind !== 'local' && rawLocalMachineId !== null) {
    throw new HttpError(
      400,
      `invalid body at localMachineId: not allowed for kind "${kind ?? 'none'}"`,
    );
  }
  let localPath: string | null = null;
  let localMachineId: string | null = rawLocalMachineId;
  if (kind === 'local') {
    const target = await validateLocalProjectTarget(
      ctx.db,
      input.teamId,
      rawLocalMachineId,
      input.localPath,
      {
        skillsDir: ctx.skillsDir,
        homeDir: ctx.homeDir,
        dataDir: ctx.dataDir,
        workspacesDir: ctx.workspacesDir,
        reposDir: ctx.reposDir,
        attachmentsDir: ctx.attachmentsDir,
        logger: ctx.logger,
      },
    );
    localPath = target.localPath;
    localMachineId = target.localMachineId;
  }
  const id = newRecordId();
  return ctx.db.transaction(
    (tx) => {
      assertProjectGithubBindingCurrent(tx, input.teamId, bindingPin, pairedDeviceId);
      const row = tx
        .insert(project)
        .values({
          id,
          name: input.name,
          teamId: input.teamId,
          repoKind: kind ?? null,
          githubRepo,
          localPath,
          localMachineId,
          ...(input.landingMode !== undefined
            ? { autonomy: { landingMode: input.landingMode } }
            : {}),
        })
        .returning()
        .get();
      if (row === undefined) throw new HttpError(500, `project ${id} was not saved`);
      return row;
    },
    { behavior: 'immediate' },
  );
}

/**
 * Backfill `project.localMachineId` for existing local projects from the runner
 * whose workspace history (OAR worker session metadata, then computer_call)
 * recorded that `localPath`. Projects with no matching history stay `null`.
 */
export function backfillLocalProjectMachineIds(
  db: Db,
  store:
    | Pick<OarStreamStore, 'readSessionMetadata'>
    | (() => Pick<OarStreamStore, 'readSessionMetadata'>),
): number {
  const pending = db
    .select({
      id: project.id,
      teamId: project.teamId,
      localPath: project.localPath,
    })
    .from(project)
    .where(
      and(
        eq(project.repoKind, 'local'),
        isNotNull(project.localPath),
        isNull(project.localMachineId),
      ),
    )
    .all();
  if (pending.length === 0) return 0;

  const resolvedStore = typeof store === 'function' ? store() : store;

  const activeMachinesByTeam = new Map<string, Set<string>>();
  for (const m of db
    .select({ id: machine.id, teamId: machine.teamId })
    .from(machine)
    .where(isNull(machine.retiredAt))
    .all()) {
    let set = activeMachinesByTeam.get(m.teamId);
    if (set === undefined) {
      set = new Set();
      activeMachinesByTeam.set(m.teamId, set);
    }
    set.add(m.id);
  }

  const teamIds = [...new Set(pending.map((p) => p.teamId))];
  const machineByTeamPath = new Map<string, string>();

  for (const teamId of teamIds) {
    const activeMachines = activeMachinesByTeam.get(teamId);
    if (!activeMachines || activeMachines.size === 0) continue;

    const workerSessions = db
      .select({ id: session.id, machineId: session.machineId })
      .from(session)
      .where(
        and(eq(session.teamId, teamId), eq(session.kind, 'worker'), isNotNull(session.machineId)),
      )
      .orderBy(desc(session.updatedAt))
      .all();

    for (const ws of workerSessions) {
      if (ws.machineId === null || !activeMachines.has(ws.machineId)) continue;
      const meta = resolvedStore.readSessionMetadata(ws.id);
      if (meta?.workspace?.repoKind !== 'local') continue;
      const key = `${teamId}\0${meta.workspace.localPath}`;
      if (!machineByTeamPath.has(key)) {
        machineByTeamPath.set(key, ws.machineId);
      }
    }

    const calls = db
      .select({ machineId: computerCall.machineId, workspace: computerCall.workspace })
      .from(computerCall)
      .where(and(eq(computerCall.teamId, teamId), isNotNull(computerCall.workspace)))
      .orderBy(desc(computerCall.createdAt))
      .all();

    for (const call of calls) {
      if (call.workspace === null || !activeMachines.has(call.machineId)) continue;
      const key = `${teamId}\0${call.workspace}`;
      if (!machineByTeamPath.has(key)) {
        machineByTeamPath.set(key, call.machineId);
      }
    }
  }

  let updated = 0;
  for (const row of pending) {
    if (row.localPath === null) continue;
    const inferred = machineByTeamPath.get(`${row.teamId}\0${row.localPath}`);
    if (inferred === undefined) continue;
    const res = db
      .update(project)
      .set({ localMachineId: inferred })
      .where(and(eq(project.id, row.id), isNull(project.localMachineId)))
      .run();
    if (res.changes === 1) updated += 1;
  }
  return updated;
}

export function backfillWorkerSessionProjectIds(
  db: Db,
  store:
    | Pick<OarStreamStore, 'readSessionMetadata'>
    | (() => Pick<OarStreamStore, 'readSessionMetadata'>),
): number {
  const pending = db
    .select({ id: session.id, teamId: session.teamId })
    .from(session)
    .where(and(eq(session.kind, 'worker'), isNull(session.projectId)))
    .all();
  if (pending.length === 0) return 0;

  const resolvedStore = typeof store === 'function' ? store() : store;
  const projects = new Set(
    db
      .select({ id: project.id, teamId: project.teamId })
      .from(project)
      .all()
      .map((row) => `${row.teamId}\0${row.id}`),
  );
  let updated = 0;
  for (const row of pending) {
    const metadata = resolvedStore.readSessionMetadata(row.id);
    const projectId = metadata?.projectId?.trim();
    if (!projectId || !projects.has(`${row.teamId}\0${projectId}`)) continue;
    const result = db
      .update(session)
      .set({ projectId })
      .where(and(eq(session.id, row.id), isNull(session.projectId)))
      .run();
    updated += result.changes;
  }
  return updated;
}

export function researchProjectId(teamId: string): string {
  return `research-${teamId}`;
}

export function ensureResearchProject(db: Pick<Db, 'insert' | 'select'>, teamId: string) {
  const id = researchProjectId(teamId);
  db.insert(project)
    .values({ id, name: uiText(localeOfTeam(db), 'misc.default_project.research'), teamId })
    .onConflictDoNothing({ target: project.id })
    .run();
  const row = db.select().from(project).where(eq(project.id, id)).get();
  if (
    row === undefined ||
    row.teamId !== teamId ||
    row.repoKind !== null ||
    row.githubRepo !== null ||
    row.localPath !== null ||
    row.archivedAt !== null
  ) {
    throw new HttpError(
      409,
      'the research project is unavailable (archived or holds a repository); ask the owner which project this belongs to',
      'research-project-unavailable',
    );
  }
  return row;
}

export function deleteProject(
  deps: ProjectDeps,
  id: string,
  beforeCommit?: (tx: ProjectTx, row: ProjectRow) => void,
  join?: ProjectTx,
): boolean {
  const run = (tx: ProjectTx) => {
    const row = tx.select().from(project).where(eq(project.id, id)).get();
    if (!row) return null;
    const running = projectRunningWork(tx, id);
    if (running.length > 0) {
      throw new HttpError(
        409,
        `cannot delete project while work is running: ${running.join('; ')}`,
        'project-running',
      );
    }
    const todoIds = tx
      .select({ id: todo.id })
      .from(todo)
      .where(eq(todo.projectId, id))
      .all()
      .map((r) => r.id);
    const buildIds =
      todoIds.length > 0
        ? tx
            .select({ id: build.id })
            .from(build)
            .where(inArray(build.todoId, todoIds))
            .all()
            .map((r) => r.id)
        : [];
    if (buildIds.length > 0) {
      tx.delete(message).where(inArray(message.conversationId, buildIds)).run();
    }
    tx.delete(memoryCorrection)
      .where(or(eq(memoryCorrection.projectId, id), inArray(memoryCorrection.buildId, buildIds)))
      .run();
    tx.delete(memoryEdit).where(eq(memoryEdit.projectId, id)).run();
    tx.delete(memoryFtsMeta).where(eq(memoryFtsMeta.projectId, id)).run();
    retireTodoDeliverables(deps.db, todoIds);
    const threadIds = tx
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(eq(chiefThread.projectId, id))
      .all()
      .map((r) => r.id);
    retireTodoPushState(tx, row.teamId, todoIds);
    retireEntityNotifications(tx, row.teamId, [...todoIds, ...threadIds]);
    tx.delete(schedule).where(eq(schedule.projectId, id)).run();
    tx.delete(secret).where(eq(secret.projectId, id)).run();
    if (todoIds.length > 0) tx.delete(todo).where(inArray(todo.id, todoIds)).run();
    for (const chiefRow of tx.select().from(chief).where(eq(chief.teamId, row.teamId)).all()) {
      const next = chiefRow.watches.filter((w) => !todoIds.includes(w.todoId));
      if (next.length !== chiefRow.watches.length) {
        tx.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
      }
    }
    moveProjectMemoriesToTeam(tx, id);
    const ftsTable = tx.get<{ name: string }>(
      sql`select name from sqlite_master where type = 'table' and name = 'memory_fts'`,
    );
    if (ftsTable !== undefined) {
      const ftsCols = tx
        .all<{ name: string }>(sql`pragma table_info('memory_fts')`)
        .map((c) => c.name);
      if (ftsCols.includes('projectId')) {
        tx.run(sql`delete from memory_fts where projectId = ${id}`);
      } else if (ftsCols.includes('project_id')) {
        tx.run(sql`delete from memory_fts where project_id = ${id}`);
      }
    }
    tx.update(chiefThread)
      .set({ projectId: null, archivedAt: sql`coalesce(${chiefThread.archivedAt}, ${nowMs()})` })
      .where(eq(chiefThread.projectId, id))
      .run();
    tx.delete(project).where(eq(project.id, id)).run();
    beforeCommit?.(tx, row);
    if (row.repoKind === 'hosted' && row.repoName !== null) {
      enqueueHostedCleanup(tx, row, `cleanup-${row.id}`);
    }
    return row;
  };
  if (join) return run(join) !== null;
  const removed = deps.db.transaction(run, { behavior: 'immediate' });
  if (removed === null) return false;
  cleanupProjectMemoryDir(deps.dataDir ?? dirname(deps.reposDir), removed.teamId, removed.id);
  dispatchHostedCleanup(deps.db, deps.reposDir);
  return true;
}

export function cleanupProjectMemoryDir(dataDir: string, teamId: string, projectId: string): void {
  const base = resolve(dataDir, 'memory', 'teams');
  const target = resolve(base, teamId, 'projects', projectId);
  if (!target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) return;
  if (!existsSync(target)) return;
  rmSync(target, { recursive: true, force: true });
}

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
      // The in-flight check must live inside this immediate write transaction:
      // the reachability probe above suspends the conversion for a network
      // round-trip, and a worker session inserted in that window is invisible
      // to any check performed outside the transaction.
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

function assertNoRunningWork(tx: ProjectTx, projectId: string): void {
  const running = projectRunningWork(tx, projectId);
  if (running.length > 0) {
    throw new HttpError(
      409,
      `kind conversion blocked: project has running work (${running.join('; ')}); wait for runs to finish or stop them first`,
    );
  }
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
