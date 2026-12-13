import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FAULT_KINDS, runSoakSession } from '../../scripts/ops/agent-soak-fuzz.mjs';
import { startFakeServiceSuite } from '../fakes/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const FEATURE_MAP_PATH = join(REPO_ROOT, '.agents/skills/verify-cairn/feature-map.json');

describe('s168 agent soak wired to s169 fake services', () => {
  it('walks all 47 s167 features against fake model, OAuth, and IM servers with scheduled 429 rate-limit faults', async () => {
    const fakes = await startFakeServiceSuite({
      model: { defaultReply: { text: 'soak-ok' } },
    });
    const dir = mkdtempSync(join(tmpdir(), 's168-fakes-soak-'));
    const historyPath = join(dir, 'history.json');
    let rateLimitsObserved = 0;
    let oauthChecks = 0;
    let imChecks = 0;

    try {
      const report = await runSoakSession({
        featureMapPath: FEATURE_MAP_PATH,
        resultsPath: historyPath,
        seed: 1682026,
        maxSteps: 50,
        durationMs: 30_000,
        faultEverySteps: 10,
        runners: ['tw-dev-linux', 'macmini-tauri', 'temp-home-client'],
        executeStep: async ({ feature, fuzz, fault }) => {
          if (fault === 'rate_limit_429') {
            fakes.model.enqueue({
              status: 429,
              errorMessage: 'rate limit injected by s168 soak',
            });
            const res = await fetch(`${fakes.model.url}/v1/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                model: 'fake-soak-model',
                messages: [{ role: 'user', content: 'soak-rate-limit' }],
              }),
            });
            if (res.status === 429) rateLimitsObserved += 1;
            expect(res.status).toBe(429);
          } else if (feature.fakeDeps.includes('fake-oauth-server')) {
            const urls = fakes.oauth.vendorUrls('chatgpt');
            const res = await fetch(urls.deviceAuthorizationUrl, {
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ client_id: 'cairn-soak' }),
            });
            expect(res.status).toBe(200);
            oauthChecks += 1;
          } else if (feature.fakeDeps.includes('fake-im-server')) {
            const res = await fetch(`${fakes.im.url}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                channel: 'wechat',
                peerId: 'soak-peer',
                text: fuzz.text.slice(0, 120),
              }),
            });
            expect(res.status).toBeLessThan(500);
            imChecks += 1;
          } else {
            const res = await fetch(`${fakes.model.url}/v1/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                model: 'fake-soak-model',
                messages: [{ role: 'user', content: fuzz.text.slice(0, 120) }],
              }),
            });
            expect(res.status).toBe(200);
          }

          return {
            ok: true,
            blankScreen: false,
            unhandledError: null,
            stuckTask: null,
            messageAnomaly: null,
            tauriIdleRssMb: 92.0,
            serverHeapMb: process.memoryUsage().heapUsed / (1024 * 1024),
          };
        },
      });

      expect(report.verdict).toBe('pass');
      expect(report.featuresCovered).toBe(47);
      expect(report.faultKindsCovered.length).toBe(FAULT_KINDS.length);
      expect(rateLimitsObserved).toBeGreaterThanOrEqual(1);
      expect(oauthChecks + imChecks).toBeGreaterThanOrEqual(1);
    } finally {
      await fakes.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
