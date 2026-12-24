import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { githubConnection as githubConnectionTable, user as userTable } from '../src/db/schema.js';
import { defaultOwnerName } from '../src/db/seed.js';
import { adoptGithubProfile } from '../src/services/integrations/github-profile.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('github-profile service', () => {
  test('adopts GitHub avatar and display name while preserving user-renamed profiles', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const now = Date.now();
    const initialName = defaultOwnerName();
    s.db
      .update(userTable)
      .set({
        displayName: initialName,
        displayNameEdited: null,
        avatarUrl: 'https://old.example/a.png',
      })
      .where(eq(userTable.id, s.user.id))
      .run();
    s.user.displayName = initialName;
    s.user.avatarUrl = 'https://old.example/a.png';

    adoptGithubProfile({ db: s.db, user: s.user }, s.team.id);
    expect(s.user.displayName).toBe(initialName);
    expect(s.user.avatarUrl).toBe('https://old.example/a.png');

    s.db
      .insert(githubConnectionTable)
      .values({
        teamId: s.team.id,
        login: 'octocat',
        githubUserId: null,
        githubName: '   ',
        accessTokenCipher: 'cipher',
        scope: 'repo',
        createdAt: now,
      })
      .run();

    adoptGithubProfile({ db: s.db, user: s.user }, s.team.id);
    expect(s.user.displayName).toBe('octocat');
    expect(s.user.avatarUrl).toBe('https://old.example/a.png');

    s.db
      .update(userTable)
      .set({ displayName: initialName, displayNameEdited: null })
      .where(eq(userTable.id, s.user.id))
      .run();
    s.db
      .update(githubConnectionTable)
      .set({ githubUserId: 4242, githubName: '  Ada Lovelace  ' })
      .where(eq(githubConnectionTable.teamId, s.team.id))
      .run();

    adoptGithubProfile({ db: s.db, user: s.user }, s.team.id);
    expect(s.user.displayName).toBe('Ada Lovelace');
    expect(s.user.avatarUrl).toBe('https://avatars.githubusercontent.com/u/4242?v=4');

    s.db
      .update(userTable)
      .set({ displayName: 'Custom Owner', displayNameEdited: null })
      .where(eq(userTable.id, s.user.id))
      .run();
    s.user.displayName = 'Custom Owner';

    adoptGithubProfile({ db: s.db, user: s.user }, s.team.id);
    expect(s.user.displayName).toBe('Custom Owner');
  });
});
