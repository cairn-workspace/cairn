import { eq } from 'drizzle-orm';
import { githubConnection } from '../src/db/schema.js';
import {
  connectionToken,
  type GithubConnectionDeps,
  type GithubTokenDeps,
} from '../src/services/integrations/github-connection.js';

export function openStoredGithubToken(deps: GithubConnectionDeps, teamId: string): string | null {
  const row = deps.db
    .select()
    .from(githubConnection)
    .where(eq(githubConnection.teamId, teamId))
    .get();
  if (!row || row.disconnectedReason !== null) return null;
  return deps.box.open(row.accessTokenCipher);
}

export async function readConnectionTokenOrNull(
  deps: GithubTokenDeps,
  teamId: string,
): Promise<string | null> {
  const access = await connectionToken(deps, teamId);
  return 'token' in access ? access.token : null;
}
