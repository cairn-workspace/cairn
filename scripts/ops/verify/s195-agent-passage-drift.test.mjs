import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateDeployAlignment } from './agent-passage.mjs';

test('agent-passage evaluateDeployAlignment fails on harness version drift and passes when matched', () => {
  const sha = 'ff0049032f1b54c0f0826ddc1a2a1247017bfe40';
  const failResult = evaluateDeployAlignment({
    target: 'local',
    deploySha: sha,
    deployRecordSha: sha,
    versionCommit: sha.slice(0, 7),
    machines: [
      {
        id: 'm1',
        name: 'MacBook',
        online: true,
        capabilities: { runnerReleaseVersion: `0.2.0-hot.20261214.g${sha.slice(0, 7)}` },
        harnessDrift: [
          {
            runtime: 'antigravity',
            desiredVersion: '1.5.30',
            reportedVersion: '1.5.29',
            status: 'version_mismatch',
          },
        ],
      },
    ],
  });
  assert.equal(failResult.ok, false);
  assert.equal(failResult.checks.find((c) => c.id === 'harness-version-drift')?.ok, false);

  const passResult = evaluateDeployAlignment({
    target: 'local',
    deploySha: sha,
    deployRecordSha: sha,
    versionCommit: sha.slice(0, 7),
    machines: [
      {
        id: 'm1',
        name: 'MacBook',
        online: true,
        capabilities: { runnerReleaseVersion: `0.2.0-hot.20261214.g${sha.slice(0, 7)}` },
        harnessDrift: [
          {
            runtime: 'antigravity',
            desiredVersion: '1.5.30',
            reportedVersion: '1.5.30',
            status: 'matched',
          },
        ],
      },
    ],
  });
  assert.equal(passResult.ok, true);
  assert.equal(passResult.checks.find((c) => c.id === 'harness-version-drift')?.ok, true);
});
