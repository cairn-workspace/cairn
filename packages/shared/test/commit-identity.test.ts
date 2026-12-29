import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  appBotIdentity,
  type CommitFacts,
  type CommitIdentityPolicy,
  commitIdentityViolation,
  type GitIdentity,
  isAgentEnvironment,
  localCommitIdentity,
  localCommitViolation,
  pushViolation,
} from '../src/tools/commit-identity.js';

const policy = JSON.parse(
  readFileSync(new URL('../commit-identity.json', import.meta.url), 'utf8'),
) as CommitIdentityPolicy;

const bot = appBotIdentity('cairnwright', 347615582);
const web = { name: 'GitHub', email: 'noreply@github.com' };
const owner = { name: 'xiechimon', email: '157263579+xiechimon@users.noreply.github.com' };
const ownerNoreply = owner;
const legacyPolicy: CommitIdentityPolicy = {
  ...policy,
  owner: { ...policy.owner, emails: ['legacy@example.com', ...policy.owner.emails] },
};
const ownerLegacy = { name: 'xiechimon', email: 'legacy@example.com' };
const retiredUser = {
  name: 'Cairnwright',
  email: '348051526+cairnwright@users.noreply.github.com',
};
const cloud = { name: 'Claude', email: 'noreply@anthropic.com' };
const synthetic = { name: 'Session', email: 'kigv1zSwiHPke_Cl5Ci6D@cairn.local' };
const mergify = { name: 'Mergify', email: '37929162+mergify[bot]@users.noreply.github.com' };
const mergifySigner = { name: 'Mergify', email: 'commit-signer@mergify.com' };

const facts = (author: GitIdentity, committer: GitIdentity, parents = 1): CommitFacts => ({
  sha: 'a'.repeat(40),
  author,
  committer,
  parents,
});

describe('the App identity', () => {
  test('is the App bot user with its noreply email', () => {
    expect(bot).toEqual({
      name: 'cairnwright[bot]',
      email: '347615582+cairnwright[bot]@users.noreply.github.com',
    });
  });

  test('rejects a malformed slug or id', () => {
    expect(() => appBotIdentity('bad slug', 1)).toThrow();
    expect(() => appBotIdentity('cairnwright', 0)).toThrow();
  });

  test('without an App, cairn commits as a local identity', () => {
    expect(localCommitIdentity('Cairn')).toEqual({ name: 'Cairn', email: 'cairn@localhost' });
  });
});

describe('the CI allowlist', () => {
  test.each([
    ['baeb30d98 (#3486): an App commit made through the GitHub API', facts(bot, web)],
    ['an App commit made with git', facts(bot, bot)],
    ['an update-branch merge by the App', facts(bot, web, 2)],
    ['an App commit ian rebased', facts(bot, owner)],
    ['ian by hand', facts(owner, owner)],
    ['ian through his noreply email', facts(ownerNoreply, ownerNoreply)],
    ['a squash of an ian-opened PR', facts({ ...owner, name: 'Alice Chen' }, web)],
    ['a Mergify queue merge', facts(mergify, mergifySigner, 2)],
    ['a cloud session commit made with git', facts(cloud, cloud)],
    ['a cloud session merging main into its branch', facts(cloud, cloud, 2)],
    ['a cloud session commit GitHub rewrote', facts(cloud, web)],
    ['an App commit a cloud session rebased', facts(bot, cloud)],
  ])('accepts %s on a branch of this repository', (_name, commit) => {
    expect(commitIdentityViolation(policy, commit, false)).toBeNull();
  });

  test.each([
    ['the App', facts(bot, bot)],
    ['ian', facts(owner, owner)],
    ['a cloud session', facts(cloud, cloud)],
  ])('rejects %s claimed from a fork', (_name, commit) => {
    expect(commitIdentityViolation(policy, commit, true)).toMatch(/fork/);
  });

  test.each([
    ['source 2: the retired Cairnwright user', facts(retiredUser, retiredUser)],
    ['source 2 rebased by ian', facts(retiredUser, { ...owner, name: 'Alice Chen' })],
    ['source 4: the synthetic step identity', facts(synthetic, synthetic)],
    ['the old split identity', facts(retiredUser, bot)],
    ['the bot name on a forged email', facts({ ...bot, email: 'bot@evil.test' }, web)],
    ['the bot email under a human name', facts({ ...bot, name: 'xiechimon' }, web)],
    ['the owner name on a stranger email', facts({ ...owner, email: 'x@evil.test' }, web)],
    ['a Mergify non-merge commit', facts(mergify, mergifySigner, 1)],
    ['an unknown bot', facts({ name: 'x[bot]', email: '1+x[bot]@users.noreply.github.com' }, web)],
    ['ian authored but committed by someone else', facts(owner, synthetic)],
    ['the cloud name on a forged email', facts({ ...cloud, email: 'noreply@evil.test' }, web)],
    ['the cloud email under another name', facts({ ...cloud, name: 'xiechimon' }, web)],
    ['a cloud session authored but committed by someone else', facts(cloud, synthetic)],
    ['the App authored but committed by someone else', facts(bot, synthetic)],
  ])('rejects %s', (_name, commit) => {
    expect(commitIdentityViolation(policy, commit, false)).toMatch(/./);
  });
});

describe('the local hooks', () => {
  const agent = { AI_AGENT: 'claude-code_2_agent' };
  const human = { HOME: '/home/ian' };

  test('recognise each agent runtime and nothing else', () => {
    for (const name of policy.agentEnv)
      expect(isAgentEnvironment(policy, { [name]: '1' })).toBe(true);
    expect(isAgentEnvironment(policy, human)).toBe(false);
    expect(isAgentEnvironment(policy, { CLAUDECODE: '' })).toBe(false);
  });

  test('an authorized agent commits with either registered owner email', () => {
    expect(localCommitViolation(legacyPolicy, ownerLegacy, ownerLegacy, agent)).toBeNull();
    expect(localCommitViolation(policy, ownerNoreply, ownerNoreply, agent)).toBeNull();
  });

  test('an agent committing as the App is accepted', () => {
    expect(localCommitViolation(policy, bot, bot, agent)).toBeNull();
  });

  test('a cloud session committing as itself is accepted, in an agent runtime and outside one', () => {
    expect(localCommitViolation(policy, cloud, cloud, agent)).toBeNull();
    expect(localCommitViolation(policy, cloud, cloud, human)).toBeNull();
  });

  test('an agent mixing the cloud identity with another one is rejected', () => {
    expect(localCommitViolation(policy, cloud, owner, agent)).toMatch(/author and committer/);
    expect(localCommitViolation(policy, owner, cloud, agent)).toMatch(/author and committer/);
    expect(localCommitViolation(policy, cloud, bot, agent)).toMatch(/author and committer/);
    expect(localCommitViolation(policy, owner, bot, agent)).toMatch(/author and committer/);
  });

  test('ian committing by hand is accepted', () => {
    expect(localCommitViolation(policy, owner, owner, human)).toBeNull();
  });

  test('a local-only Cairn identity cannot be published without an attributed user connection', () => {
    const local = localCommitIdentity('Session');
    for (const env of [human, agent])
      expect(localCommitViolation(policy, local, local, env)).toMatch(
        /configure the product's GitHub user connection/,
      );
  });

  test.each([retiredUser, synthetic])('%o is rejected for everyone', (identity) => {
    expect(localCommitViolation(policy, identity, identity, human)).toMatch(/./);
    expect(localCommitViolation(policy, identity, identity, agent)).toMatch(/./);
  });

  test('pushes accept owner, cloud and old App commits but reject unattributed commits', () => {
    expect(pushViolation(policy, [facts(bot, bot)])).toBeNull();
    expect(pushViolation(policy, [facts(bot, web)])).toBeNull();
    expect(pushViolation(policy, [facts(cloud, cloud)])).toBeNull();
    expect(pushViolation(policy, [facts(owner, owner)])).toBeNull();
    expect(pushViolation(policy, [facts(ownerNoreply, ownerNoreply)])).toBeNull();
    expect(pushViolation(policy, [facts(synthetic, synthetic)])).toMatch(/./);
    expect(
      pushViolation(policy, [facts({ ...owner, email: 'stranger@example.com' }, owner)]),
    ).toMatch(/./);
  });
});
