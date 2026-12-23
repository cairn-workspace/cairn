import { existsSync } from 'node:fs';
import type { SecretBox } from '@cairn/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, type project, team } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { FetchLike, GithubRepoProbe } from '../../lib/github.js';
import { githubRepoReachable } from '../../lib/github.js';
import { githubAppGrantHint, isGithubAppScopedToken } from '../../lib/github-access-hint.js';
import type { CairnSourceRoots } from '../../lib/local-source.js';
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
import { pairedDeviceExists } from '../machines/paired-devices.js';
import type { OAuthClientConfig } from '../providers/oauth.js';
import type { ConversationStreamHub } from '../system/events.js';
import { expandHomePath, validateLocalRepoPath, validateRemoteLocalRepoPath } from './git.js';

export type ProjectRow = typeof project.$inferSelect;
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

  resolveWorkspacesDir?: () => string | undefined;
  reposDir?: string;
  attachmentsDir?: string;
  logger?: { info(obj: object, msg: string): void };
}

type ProjectReader = Pick<Db, 'all'>;

export function projectRunningWork(db: ProjectReader, projectId: string): string[] {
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

export function assertProjectGithubBindingCurrent(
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

export function normalizeLocalMachineId(raw: string | null | undefined): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

export function assertLocalMachineExists(db: Db, teamId: string, machineId: string): void {
  const owner = db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (owner === undefined) {
    throw new HttpError(400, `invalid body at localMachineId: machine "${machineId}" not found`);
  }
}

export async function validateLocalProjectTarget(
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

export function assertNoRunningWork(tx: ProjectTx, projectId: string): void {
  const running = projectRunningWork(tx, projectId);
  if (running.length > 0) {
    throw new HttpError(
      409,
      `kind conversion blocked: project has running work (${running.join('; ')}); wait for runs to finish or stop them first`,
    );
  }
}
