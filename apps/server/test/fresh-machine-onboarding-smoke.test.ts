import { join } from 'node:path';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { describe, expect, test } from 'vitest';
import {
  ONBOARDING_SLO_MS,
  runFreshMachineOnboardingSmoke,
} from '../../../scripts/ops/verify/fresh-machine-onboarding-smoke.mjs';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { bootServer } from './helpers.js';

describe('fresh-machine onboarding smoke (#6566)', () => {
  test('clean CAIRN_HOME -> owner boot -> device pair -> runner enroll -> first task within 5 minutes', async () => {
    const root = makeTestTempDir('fresh-machine-onboarding-');
    const dbPath = join(root, 'server.db');
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'data');
    const ownerToken = 'owner-fresh-onboarding-smoke-6566';
    const environmentId = 'env-fresh-smoke-6566';

    writeOwnerPassword(homeDir, 'fresh-machine-smoke-password-6566');

    const db = openDbWithHandle(dbPath).db;
    const srv = bootServer({
      db,
      homeDir,
      dataDir,
      authToken: ownerToken,
      loopbackOwner: false,
      vapidKeys: null,
      webOrigin: 'cairn.example.com',
      remote: {
        environmentId,
        listenHost: '127.0.0.1',
        listenPort: 8787,
      },
    });

    try {
      const appFetch: typeof fetch = async (input, init) => {
        const raw =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(raw);
        return srv.app.request(`${parsed.pathname}${parsed.search}`, init);
      };

      const report = await runFreshMachineOnboardingSmoke({
        serverUrl: 'http://127.0.0.1:8787',
        ownerToken,
        environmentId,
        fetch: appFetch,
      });

      expect(report.ok).toBe(true);
      expect(report.withinSlo).toBe(true);
      expect(report.totalMs).toBeLessThanOrEqual(ONBOARDING_SLO_MS);
      expect(report.deviceId).toBeTruthy();
      expect(report.machineId).toBeTruthy();
      expect(report.projectId).toBeTruthy();
      expect(report.todoId).toBeTruthy();
      expect(report.stages.map((s) => s.name)).toEqual([
        'unauthenticated_guard',
        'owner_boot_health',
        'remote_pairing',
        'runner_enrollment',
        'first_task',
      ]);
    } finally {
      srv.dispose();
    }
  });
});
