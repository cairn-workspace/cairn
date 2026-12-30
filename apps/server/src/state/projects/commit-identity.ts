import { type GitIdentity, githubUserCommitIdentity, localCommitIdentity } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { githubConnection } from '../../db/schema.js';

export function resolveCommitIdentity(
  deps: { db: Db; githubAppIdentity?: GitIdentity | null | undefined },
  teamId: string,
): GitIdentity {
  if (deps.githubAppIdentity) return deps.githubAppIdentity;
  const connection = deps.db
    .select({
      login: githubConnection.login,
      githubUserId: githubConnection.githubUserId,
      githubName: githubConnection.githubName,
    })
    .from(githubConnection)
    .where(eq(githubConnection.teamId, teamId))
    .get();
  return connection === undefined
    ? localCommitIdentity('Cairn')
    : githubUserCommitIdentity(connection);
}
