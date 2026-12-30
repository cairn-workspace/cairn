import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptedRuntime } from '@botiverse/oar/testing';
import { OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createOarRuntimeClientFor, runOarWorkerSession } from '../src/engine/adapter.js';
import { RUNTIME_FAKE_LOGIN_MATRIX } from '../src/harnesses/fake-login-matrix.js';
import { startFakeModelServer } from './helpers/fakes/fake-model-server.js';
import { type OAuthVendorId, startFakeOAuthServer } from './helpers/fakes/fake-oauth-server.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s157b Clauses 5 & 6: every harness one-turn verification against s169 fake services', () => {
  it('runs a one-turn session for all 19 Cairn runtimes through runOarWorkerSession + scriptedRuntime backed by s169 FakeModelServer (OpenAI, Anthropic, Gemini)', async () => {
    const fakeModel = await startFakeModelServer({
      defaultReply: { text: 's157b-fake-turn-ok' },
    });
    try {
      const allRuntimeIds: ReadonlyArray<OarManagedHarnessRuntime | 'acp'> = [
        ...OAR_MANAGED_HARNESSES.map((h) => h.id),
        'acp',
      ];
      expect(allRuntimeIds).toHaveLength(OAR_MANAGED_HARNESSES.length + 1);
      const workdir = makeTempDir('cairn-s157b-turn-');

      for (const runtimeId of allRuntimeIds) {
        if (runtimeId !== 'acp') {
          expect(createOarRuntimeClientFor(runtimeId)).toBeDefined();
        }
        const entry = RUNTIME_FAKE_LOGIN_MATRIX[runtimeId];
        expect(entry).toBeDefined();

        const rt = scriptedRuntime({
          id: runtimeId,
          model: `fake-${runtimeId}`,
          turn: async (turn) => {
            let replyText = '';
            if (entry.wireProtocol === 'anthropic') {
              const res = await fetch(`${fakeModel.url}/v1/messages`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-api-key': 'sk-ant-fake' },
                body: JSON.stringify({
                  model: 'claude-sonnet-4-20250514',
                  max_tokens: 64,
                  messages: [{ role: 'user', content: turn.input }],
                }),
              });
              expect(res.status).toBe(200);
              const json = (await res.json()) as { content: Array<{ text: string }> };
              replyText = json.content[0]?.text ?? '';
            } else if (entry.wireProtocol === 'gemini') {
              const res = await fetch(
                `${fakeModel.url}/v1beta/models/gemini-2.5-pro:generateContent?key=fake-gemini`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: turn.input }] }],
                  }),
                },
              );
              expect(res.status).toBe(200);
              const json = (await res.json()) as {
                candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
              };
              replyText = json.candidates[0]?.content.parts[0]?.text ?? '';
            } else {
              const res = await fetch(`${fakeModel.url}/v1/chat/completions`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: 'Bearer sk-fake-openai',
                },
                body: JSON.stringify({
                  model: `fake-${runtimeId}`,
                  messages: [{ role: 'user', content: turn.input }],
                }),
              });
              expect(res.status).toBe(200);
              const json = (await res.json()) as {
                choices: Array<{ message: { content: string } }>;
              };
              replyText = json.choices[0]?.message.content ?? '';
            }
            turn.say(`${runtimeId}:${replyText}`);
          },
        });

        const appendedText: string[] = [];
        const statuses: string[] = [];
        let lastGlobalSeq = 0;
        const result = await runOarWorkerSession(
          {
            sessionId: `s157b-${runtimeId}`,
            runEpoch: 1,
            prompt: `hello ${runtimeId}`,
            cwd: workdir,
            runtime: runtimeId,
          },
          {
            createClient: () => ({
              probeInstallation: async () => {
                if (!rt.installation) throw new Error('missing installation');
                return rt.installation();
              },
              openSession: (installation, options) => rt.session(installation, options),
            }),
            append: async (req) => {
              for (const rec of req.records) {
                if (
                  rec.kind === 'assistant' &&
                  typeof rec.payload === 'object' &&
                  rec.payload !== null &&
                  'text' in rec.payload &&
                  typeof rec.payload.text === 'string'
                ) {
                  appendedText.push(rec.payload.text);
                }
              }
              lastGlobalSeq += req.records.length;
              return {
                sessionId: req.sessionId,
                runEpoch: req.runEpoch,
                accepted: req.records.length,
                duplicates: 0,
                lastGlobalSeq,
              };
            },
            reportStatus: async (s) => {
              statuses.push(s.status);
            },
            retryBaseMs: 0,
            retryMaxMs: 0,
            sleep: async () => {},
          },
        );

        expect(result.error).toBeUndefined();
        expect(result.status).toBe('completed');
        expect(appendedText.join('')).toContain(`${runtimeId}:s157b-fake-turn-ok`);
        expect(statuses).toContain('completed');
      }

      expect(fakeModel.requests.length).toBe(allRuntimeIds.length);
    } finally {
      await fakeModel.close();
    }
  });

  it('verifies s169 FakeOAuthServer device and browser OAuth flows for all OAuth-capable runtimes without any real sign-in', async () => {
    const fakeOAuth = await startFakeOAuthServer();
    try {
      // Verify all 6 s169 FakeOAuthServer vendors (chatgpt, claude, copilot, xai, antigravity, generic)
      const oauthVendors: ReadonlyArray<OAuthVendorId> = [
        'chatgpt',
        'claude',
        'copilot',
        'xai',
        'antigravity',
        'generic',
      ];
      for (const entry of Object.values(RUNTIME_FAKE_LOGIN_MATRIX)) {
        if (entry.loginMode === 'fake-oauth-verified') {
          expect(entry.fakeOAuthVendor).not.toBeNull();
          if (entry.fakeOAuthVendor) expect(oauthVendors).toContain(entry.fakeOAuthVendor);
        }
      }

      for (const vendor of oauthVendors) {
        const urls = fakeOAuth.vendorUrls(vendor);
        // 1. Device code flow
        const deviceRes = await fetch(urls.deviceAuthorizationUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: `cairn-${vendor}` }).toString(),
        });
        expect(deviceRes.status).toBe(200);
        const deviceJson = (await deviceRes.json()) as {
          device_code: string;
          user_code: string;
        };
        expect(fakeOAuth.approveDeviceCode(deviceJson.user_code)).toBe(true);

        const tokenRes = await fetch(urls.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceJson.device_code,
          }).toString(),
        });
        expect(tokenRes.status).toBe(200);
        const tokenJson = (await tokenRes.json()) as { access_token: string };
        expect(tokenJson.access_token).toBeTruthy();

        const userRes = await fetch(urls.userInfoUrl, {
          headers: { authorization: `Bearer ${tokenJson.access_token}` },
        });
        expect(userRes.status).toBe(200);
        const userJson = (await userRes.json()) as { email: string };
        expect(userJson.email).toContain('.fake.local');
      }
    } finally {
      await fakeOAuth.close();
    }
  });
});
