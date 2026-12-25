import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { secret } from '../../db/schema.js';
import { createSecret, deleteSecret, type SecretDeps, updateSecret } from './secrets.js';

function readTeamSecretRow(db: Db, teamId: string, name: string) {
  return db
    .select({ id: secret.id, valueCipher: secret.valueCipher })
    .from(secret)
    .where(and(eq(secret.teamId, teamId), eq(secret.name, name), isNull(secret.projectId)))
    .get();
}

export function readTeamSecretValue(deps: SecretDeps, teamId: string, name: string): string | null {
  const row = readTeamSecretRow(deps.db, teamId, name);
  if (row?.valueCipher == null) return null;
  try {
    const value = deps.box.open(row.valueCipher).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function upsertTeamSecret(
  deps: SecretDeps,
  teamId: string,
  name: string,
  value: string,
  description: string,
): void {
  const row = readTeamSecretRow(deps.db, teamId, name);
  if (row === undefined) {
    createSecret(deps, { teamId, name, description, value });
    return;
  }
  updateSecret(deps, teamId, row.id, { value });
}

export function removeTeamSecret(deps: SecretDeps, teamId: string, name: string): void {
  const row = readTeamSecretRow(deps.db, teamId, name);
  if (row !== undefined) deleteSecret(deps, teamId, row.id);
}
