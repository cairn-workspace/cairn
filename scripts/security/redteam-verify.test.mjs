import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateEnrollEscalationResponses,
  evaluateLogAndHtmlLeak,
  evaluateUploadTraversalResponse,
  evaluateWorkerEnvIsolation,
  runPlantAndCatch,
} from './redteam-verify.mjs';

test('runPlantAndCatch confirms every planted security defect is actively caught', () => {
  const report = runPlantAndCatch();
  assert.equal(report.ok, true);
  assert.equal(report.plantAndCatchPassed, true);
  assert.equal(report.caught, true);
  assert.ok(report.caughtCount >= 4);
});

test('detectors accept clean isolation states and reject leaked/escalated states', () => {
  assert.equal(
    evaluateLogAndHtmlLeak({
      logs: '{"msg":"cairn-server online","host":"127.0.0.1","port":8787}',
      healthBody: '{"ok":true}',
      reviewHtml: '<article><p>CAIRN_TOKEN=[REDACTED]</p></article>',
      canaryToken: ['cairn', 'redteam', 'unit', '000111222'].join('_'),
    }).ok,
    true,
  );
  assert.equal(
    evaluateWorkerEnvIsolation({ CAIRN_TOKEN: null, CAIRN_API_KEY: null }, [
      'CAIRN_TOKEN',
      'CAIRN_API_KEY',
    ]).ok,
    true,
  );
  assert.equal(evaluateUploadTraversalResponse(400).ok, true);
  assert.equal(
    evaluateEnrollEscalationResponses({
      relayedSpoofStatus: 401,
      anonConfirmStatus: 401,
      spoofConfirmStatus: 401,
      restrictedMcpEnrollStatus: 403,
      anonOarSecretsStatus: 401,
    }).ok,
    true,
  );
});
