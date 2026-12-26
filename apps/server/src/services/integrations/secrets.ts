import type {
  SecretAuditOutcome,
  SecretAuditRecord,
  SecretBox,
  SecretDelivery,
  SecretHttpPolicy,
  SecretKind,
  SecretListEntry,
  SecretRecord,
} from '@cairn/shared';
import {
  isComposioSecretName,
  isDaemonReadSecretName,
  isHttpSecretValue,
  isReservedSecretEnvName,
  normalizeSecretOrigin,
  replaceSecretValueGroup,
  SECRET_DESCRIPTION_MAX_CHARS,
  SECRET_NAME_MAX_CHARS,
  SECRET_NAME_PATTERN,
  SECRET_NAME_RULE,
  tracingRedactionValues,
} from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project, secret, secretAudit } from '../../db/schema.js';
import { sha256Hex } from '../../lib/crypto.js';
import { conflict, HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { listedProjects } from '../projects/project-scope.js';
import { assertProjectWritable } from '../projects/project-writable.js';

export interface SecretDeps {
  db: Db;
  box: SecretBox;
  logger?: { warn(obj: Record<string, unknown>, msg: string): void };
}

type SecretRow = typeof secret.$inferSelect;

const RESERVED_WORKER_SECRET_PREFIXES = [
  'im.',
  'oauth.',
  'mail.',
  'web_search.',
  'tracing.',
] as const;

function isReservedWorkerSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    isComposioSecretName(name) ||
    isReservedSecretEnvName(name) ||
    RESERVED_WORKER_SECRET_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function assertNotReservedEnvName(name: string): void {
  if (isReservedSecretEnvName(name)) {
    throw new HttpError(400, `secret name ${name} is reserved and cannot be granted`);
  }
}

export function recordSecretAudit(
  db: Pick<Db, 'insert'>,
  input: {
    teamId: string;
    name: string;
    sessionId: string;
    projectId: string | null;
    machineId?: string | null;
    outcome: SecretAuditOutcome;
  },
): SecretAuditRecord {
  const row: SecretAuditRecord = {
    id: newRecordId(),
    teamId: input.teamId,
    name: input.name,
    sessionId: input.sessionId,
    projectId: input.projectId,
    machineId: input.machineId ?? null,
    outcome: input.outcome,
    createdAt: nowMs(),
  };
  db.insert(secretAudit).values(row).run();
  return row;
}

export function listSecretAudits(
  db: Pick<Db, 'select'>,
  teamId: string,
  limit = 100,
): SecretAuditRecord[] {
  return db
    .select()
    .from(secretAudit)
    .where(eq(secretAudit.teamId, teamId))
    .orderBy(desc(secretAudit.createdAt))
    .limit(Math.max(1, Math.min(limit, 500)))
    .all();
}

function isEnvRow(row: SecretRow): boolean {
  return (
    row.valueCipher !== null &&
    row.delivery === 'plaintext' &&
    row.envSeal === sha256Hex(row.valueCipher)
  );
}

function toSecretRecord(row: SecretRow): SecretRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    name: row.name,
    description: row.description,
    delivery: row.delivery,
    http: httpPolicyOf(row),
    policyRevision: row.policyRevision,
    kind: isEnvRow(row) ? 'env' : 'secret',
    updatedAt: row.updatedAt,
  };
}

function sealValue(deps: SecretDeps, value: string, kind: SecretKind) {
  const valueCipher = deps.box.seal(value);
  return { valueCipher, envSeal: kind === 'env' ? sha256Hex(valueCipher) : null };
}

function assertStorable(kind: SecretKind, delivery: SecretDelivery, value: string): void {
  if (kind === 'env' && delivery === 'http')
    throw new HttpError(400, 'an environment variable cannot use http delivery');
  if (kind === 'secret' && value === '') throw new HttpError(400, 'a secret value cannot be empty');
}

function httpPolicyOf(row: SecretRow): SecretHttpPolicy | null {
  if (row.httpOrigin === null || row.httpHeader === null || row.httpTemplate === null) return null;
  return { origin: row.httpOrigin, header: row.httpHeader, template: row.httpTemplate };
}

function policyColumns(delivery: SecretDelivery, policy: SecretHttpPolicy | undefined | null) {
  if (delivery === 'plaintext') {
    if (policy != null) throw new HttpError(400, 'a plaintext secret takes no http policy');
    return { delivery, httpOrigin: null, httpHeader: null, httpTemplate: null };
  }
  if (policy == null) throw new HttpError(400, 'an http secret needs origin, header and template');
  const httpOrigin = normalizeSecretOrigin(policy.origin);
  if (httpOrigin === null) throw new HttpError(400, 'origin must be https://host on port 443');
  return {
    delivery,
    httpOrigin,
    httpHeader: policy.header,
    httpTemplate: policy.template,
  };
}

function assertHttpDeliverable(name: string, value: string): void {
  if (isDaemonReadSecretName(name))
    throw new HttpError(400, `secret ${name} is read by the daemon and cannot use http delivery`);
  if (!isHttpSecretValue(value))
    throw new HttpError(400, 'an http secret value cannot be empty or hold control characters');
}

function getRow(deps: SecretDeps, teamId: string, id: string): SecretRow | undefined {
  return deps.db
    .select()
    .from(secret)
    .where(and(eq(secret.id, id), eq(secret.teamId, teamId)))
    .get();
}

function assertNameFree(
  deps: SecretDeps,
  teamId: string,
  projectId: string | null,
  name: string,
  exceptId?: string,
): void {
  const dup = deps.db
    .select({ id: secret.id })
    .from(secret)
    .where(
      and(
        eq(secret.teamId, teamId),
        eq(secret.name, name),
        projectId === null ? isNull(secret.projectId) : eq(secret.projectId, projectId),
      ),
    )
    .all()
    .find((r) => r.id !== exceptId);
  if (dup) throw conflict(`secret ${name} already exists`);
}

function teamRows(deps: SecretDeps, teamId: string): SecretRow[] {
  return deps.db
    .select()
    .from(secret)
    .where(eq(secret.teamId, teamId))
    .orderBy(asc(secret.name))
    .all();
}

export function listSecretsWithEnvValues(deps: SecretDeps, teamId: string): SecretListEntry[] {
  return teamRows(deps, teamId).map((row) => {
    const record = toSecretRecord(row);
    if (record.kind !== 'env' || row.valueCipher === null) return record;
    return { ...record, value: deps.box.open(row.valueCipher) };
  });
}

export function createSecret(
  deps: SecretDeps,
  input: {
    teamId: string;
    name: string;
    description?: string | null;
    value: string;
    projectId?: string | null;
    delivery?: SecretDelivery;
    http?: SecretHttpPolicy;
    kind?: SecretKind;
  },
): SecretRecord {
  const kind = input.kind ?? 'secret';
  if (input.name.length > SECRET_NAME_MAX_CHARS) {
    throw new HttpError(400, `name must be at most ${SECRET_NAME_MAX_CHARS} characters`);
  }
  if (input.description != null && input.description.length > SECRET_DESCRIPTION_MAX_CHARS) {
    throw new HttpError(
      400,
      `description must be at most ${SECRET_DESCRIPTION_MAX_CHARS} characters`,
    );
  }
  assertNotReservedEnvName(input.name);
  const policy = policyColumns(input.delivery ?? 'plaintext', input.http);
  assertStorable(kind, policy.delivery, input.value);
  if (policy.delivery === 'http') assertHttpDeliverable(input.name, input.value);
  const projectId = input.projectId ?? null;
  if (projectId !== null) {
    const owned = deps.db
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.id, projectId), listedProjects(input.teamId)))
      .get();
    if (!owned) throw notFound(`project ${projectId}`);
    assertProjectWritable(deps.db, input.teamId, projectId);
  }
  assertNameFree(deps, input.teamId, projectId, input.name);
  const id = newRecordId();
  deps.db
    .insert(secret)
    .values({
      id,
      teamId: input.teamId,
      projectId,
      name: input.name,
      description: input.description ?? null,
      ...sealValue(deps, input.value, kind),
      usernameCipher: null,
      ...policy,
      updatedAt: nowMs(),
    })
    .run();
  const row = getRow(deps, input.teamId, id);
  if (!row) throw new Error('secret missing after insert');
  syncRegisteredTeamSecrets(deps);
  return toSecretRecord(row);
}

export function updateSecret(
  deps: SecretDeps,
  teamId: string,
  id: string,
  patch: {
    name?: string;
    description?: string | null;
    value?: string;
    delivery?: SecretDelivery;
    http?: SecretHttpPolicy;
    kind?: 'secret';
  },
): SecretRecord {
  const row = getRow(deps, teamId, id);
  if (!row) throw notFound(`secret ${id}`);
  if (row.projectId !== null) assertProjectWritable(deps.db, teamId, row.projectId);
  if (patch.name !== undefined && patch.name.length > SECRET_NAME_MAX_CHARS) {
    throw new HttpError(400, `name must be at most ${SECRET_NAME_MAX_CHARS} characters`);
  }
  if (patch.name !== undefined && !SECRET_NAME_PATTERN.test(patch.name)) {
    throw new HttpError(400, SECRET_NAME_RULE);
  }
  if (patch.description != null && patch.description.length > SECRET_DESCRIPTION_MAX_CHARS) {
    throw new HttpError(
      400,
      `description must be at most ${SECRET_DESCRIPTION_MAX_CHARS} characters`,
    );
  }
  if (patch.name !== undefined) {
    assertNotReservedEnvName(patch.name);
  }
  const wasEnv = isEnvRow(row);
  const kind: SecretKind = patch.kind ?? (wasEnv ? 'env' : 'secret');
  if (patch.name !== undefined && patch.name !== row.name) {
    assertNameFree(deps, teamId, row.projectId, patch.name, id);
  }
  const delivery = patch.delivery ?? row.delivery;
  const policy = policyColumns(
    delivery,
    delivery === 'http' ? (patch.http ?? httpPolicyOf(row)) : patch.http,
  );
  const policyChanged =
    policy.delivery !== row.delivery ||
    policy.httpOrigin !== row.httpOrigin ||
    policy.httpHeader !== row.httpHeader ||
    policy.httpTemplate !== row.httpTemplate;
  if (row.delivery === 'http' && policyChanged && patch.value === undefined)
    throw new HttpError(
      400,
      'changing the target of an http secret, or making it plaintext, needs a new value',
    );
  const resultingValue =
    patch.value ?? (row.valueCipher === null ? '' : deps.box.open(row.valueCipher));
  assertStorable(kind, policy.delivery, resultingValue);
  if (policy.delivery === 'http') {
    assertHttpDeliverable(patch.name ?? row.name, resultingValue);
  }
  deps.db
    .update(secret)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.value !== undefined
        ? sealValue(deps, patch.value, kind)
        : kind === 'env'
          ? {}
          : { envSeal: null }),
      usernameCipher: null,
      ...policy,
      updatedAt: nowMs(),
      ...(policyChanged || patch.value !== undefined
        ? { policyRevision: row.policyRevision + 1 }
        : {}),
    })
    .where(eq(secret.id, id))
    .run();
  const updated = getRow(deps, teamId, id);
  if (!updated) throw new Error('secret missing after update');
  syncRegisteredTeamSecrets(deps);
  return toSecretRecord(updated);
}

export function deleteSecret(
  deps: SecretDeps,
  teamId: string,
  id: string,
  _options?: { allowManaged?: boolean },
): boolean {
  const row = getRow(deps, teamId, id);
  if (!row) return false;
  if (row.projectId !== null) assertProjectWritable(deps.db, teamId, row.projectId);
  deps.db.delete(secret).where(eq(secret.id, id)).run();
  syncRegisteredTeamSecrets(deps);
  return true;
}

export function syncRegisteredTeamSecrets(deps: SecretDeps): void {
  const rows = deps.db.select().from(secret).all();
  const values: string[] = [];
  for (const row of rows) {
    if (row.valueCipher === null || row.usernameCipher !== null) continue;
    if (isEnvRow(row)) continue;
    try {
      const plaintext = deps.box.open(row.valueCipher);
      if (plaintext !== '') {
        values.push(plaintext, ...tracingRedactionValues(row.name, plaintext));
      }
    } catch (err) {
      deps.logger?.warn(
        { err, secretId: row.id },
        'failed to decrypt team secret while refreshing redaction list',
      );
    }
  }
  replaceSecretValueGroup('team-secrets', [{ values }]);
}

export interface HttpSecretRow {
  id: string;
  name: string;
  revision: number;
  policy: SecretHttpPolicy;
  valueCipher: string | null;
}

export interface SecretGrants {
  values: Record<string, string>;
  env: Record<string, string>;
  http: HttpSecretRow[];
}

function isWorkerGrantRow(row: SecretRow, projectId: string | null): boolean {
  return (
    (row.projectId === null || row.projectId === projectId) &&
    row.usernameCipher === null &&
    !isReservedWorkerSecretName(row.name)
  );
}

function workerGrantRows(
  db: Db,
  teamId: string,
  ids: readonly string[],
  projectId: string | null,
): SecretRow[] {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(secret)
    .where(and(eq(secret.teamId, teamId), inArray(secret.id, [...ids])))
    .all()
    .filter((row) => isWorkerGrantRow(row, projectId));
}

/** Names granted to a worker ACL without opening or decrypting any secret value. */
export function grantedSecretNames(
  db: Db,
  teamId: string,
  ids: readonly string[],
  projectId: string | null,
): string[] {
  return [...new Set(workerGrantRows(db, teamId, ids, projectId).map((row) => row.name))].sort();
}

export function openTeamSecret(deps: SecretDeps, teamId: string, name: string): string | null {
  const row = deps.db
    .select()
    .from(secret)
    .where(and(eq(secret.teamId, teamId), isNull(secret.projectId), eq(secret.name, name)))
    .get();
  if (row?.delivery !== 'plaintext' || row.valueCipher === null) return null;
  return deps.box.open(row.valueCipher);
}

export function openSecretValues(
  deps: SecretDeps,
  teamId: string,
  ids: readonly string[],
  projectId: string | null,
): Record<string, string> {
  return openSecretGrants(deps, teamId, ids, projectId).values;
}

/** Opens only `kind: 'env'` plaintext grants for safe worker environment injection. */
export function openEnvSecretValues(
  deps: SecretDeps,
  teamId: string,
  ids: readonly string[],
  projectId: string | null,
): Record<string, string> {
  return openSecretGrants(deps, teamId, ids, projectId).env;
}

/** Opens a single granted plaintext secret by name for on-demand `get_secret` HostTool reads. */
export function openGrantedSecretValue(
  deps: SecretDeps,
  teamId: string,
  ids: readonly string[],
  projectId: string | null,
  name: string,
): string | null {
  const values = openSecretValues(deps, teamId, ids, projectId);
  return Object.hasOwn(values, name) ? (values[name] ?? null) : null;
}

export function openSecretGrants(
  deps: SecretDeps,
  teamId: string,
  ids: readonly string[],
  projectId: string | null,
): SecretGrants {
  if (ids.length === 0) return { values: {}, env: {}, http: [] };
  const granted = workerGrantRows(deps.db, teamId, ids, projectId);
  const names = [...new Set(granted.map((row) => row.name))];
  const projectRows =
    projectId === null || names.length === 0
      ? []
      : deps.db
          .select()
          .from(secret)
          .where(
            and(
              eq(secret.teamId, teamId),
              eq(secret.projectId, projectId),
              inArray(secret.name, names),
            ),
          )
          .all()
          .filter((row) => isWorkerGrantRow(row, projectId));
  const values: Record<string, string> = {};
  const env: Record<string, string> = {};
  const http = new Map<string, HttpSecretRow>();
  for (const row of [
    ...granted.filter((r) => r.projectId === null),
    ...projectRows,
    ...granted.filter((r) => r.projectId !== null),
  ]) {
    if (row.delivery === 'http') {
      delete values[row.name];
      delete env[row.name];
      const policy = httpPolicyOf(row);
      if (policy === null) http.delete(row.name);
      else
        http.set(row.name, {
          id: row.id,
          name: row.name,
          revision: row.policyRevision,
          policy,
          valueCipher: row.valueCipher,
        });
      continue;
    }
    if (
      row.delivery !== 'plaintext' ||
      row.valueCipher === null ||
      row.usernameCipher !== null ||
      isReservedWorkerSecretName(row.name)
    )
      continue;
    http.delete(row.name);
    const opened = deps.box.open(row.valueCipher);
    values[row.name] = opened;
    if (isEnvRow(row)) env[row.name] = opened;
    else delete env[row.name];
  }
  return { values, env, http: [...http.values()] };
}
