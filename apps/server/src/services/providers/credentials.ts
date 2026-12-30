import { createHmac } from 'node:crypto';
import { BRAND, maskApiKey } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { apiKey } from '../../db/schema.js';
import { hashCredential } from '../../lib/hash.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { KeySecretBox } from '../../lib/secret-box.js';

export function issueStepGitCredential(
  deps: { db: Db; box: Pick<KeySecretBox, 'keyBytes'> },
  input: { teamId: string; stepId: string; claimedAt: number | null; runEpoch?: number },
): { username: string; password: string } {
  const plaintext = `${BRAND.apiKeyPrefix}${createHmac('sha256', deps.box.keyBytes)
    .update(`step-git-key-v1\0${input.stepId}\0${input.claimedAt ?? 0}`)
    .digest('hex')
    .slice(0, 48)}`;
  const name = stepGitKeyName(input.stepId);
  const hash = hashCredential(plaintext);
  const existing = deps.db.select().from(apiKey).where(eq(apiKey.name, name)).all();
  if (
    existing.length !== 1 ||
    existing[0]?.keyHash !== hash ||
    existing[0]?.claimGeneration !== (input.runEpoch ?? input.claimedAt)
  ) {
    deps.db.delete(apiKey).where(eq(apiKey.name, name)).run();
    deps.db
      .insert(apiKey)
      .values({
        id: newRecordId(),
        teamId: input.teamId,
        name,
        gitAccess: true,
        mcpAccess: false,
        machineAccess: false,
        toolGrants: { read: [], write: [] },
        keyHash: hash,
        masked: maskApiKey(plaintext),
        createdAt: nowMs(),
        claimGeneration: input.runEpoch ?? input.claimedAt,
      })
      .run();
  }
  return { username: 'git', password: plaintext };
}

const STEP_GIT_KEY_PREFIX = 'git-step-';

function stepGitKeyName(stepId: string): string {
  return `${STEP_GIT_KEY_PREFIX}${stepId}`;
}
