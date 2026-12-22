import { createPiProviderAuth } from '@botiverse/oar';
import type { AccountLoginPayload } from '@cairn/shared';
import { isLoopbackHost } from '@cairn/shared/loopback';
import { readJsonRecord, writeJsonAtomic0600 } from './server-host-accounts-store.js';
import type { MinimalPiProviderAuth, ServerLoginSession } from './server-host-accounts-types.js';
import { SERVER_HOST_MACHINE_ID } from './server-host-accounts-types.js';

export function isTerminal(state: AccountLoginPayload['state']): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

export function toPayload(s: ServerLoginSession): AccountLoginPayload {
  return {
    machineId: SERVER_HOST_MACHINE_ID,
    vendor: s.vendor,
    loginId: s.loginId,
    state: s.state,
    ...(s.url !== undefined ? { url: s.url } : {}),
    ...(s.userCode !== undefined ? { userCode: s.userCode } : {}),
    ...(s.accountId !== undefined ? { accountId: s.accountId } : {}),
    ...(s.error !== undefined ? { error: s.error } : {}),
  };
}

export function loopbackTestRelayBaseUrl(): string | null {
  const raw = process.env.CAIRN_TEST_PI_OAUTH_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!isLoopbackHost(parsed.hostname)) return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export async function defaultPiProviderAuthFactory(paths: {
  readonly authPath: string;
  readonly modelsPath: string;
}): Promise<MinimalPiProviderAuth> {
  const testRelayUrl = loopbackTestRelayBaseUrl();
  if (testRelayUrl === null) {
    return createPiProviderAuth({
      authPath: paths.authPath,
      modelsPath: paths.modelsPath,
    });
  }
  return {
    async status(providerId: string) {
      const real = await createPiProviderAuth({
        authPath: paths.authPath,
        modelsPath: paths.modelsPath,
      });
      return real.status(providerId);
    },
    async logout(providerId: string) {
      const real = await createPiProviderAuth({
        authPath: paths.authPath,
        modelsPath: paths.modelsPath,
      });
      await real.logout(providerId);
    },
    async login(providerId, method, interaction) {
      const startRes = await fetch(`${testRelayUrl}/oauth/device`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId, method }),
        ...(interaction.signal !== undefined ? { signal: interaction.signal } : {}),
      });
      if (!startRes.ok) {
        throw new Error(`Test OAuth device endpoint returned ${startRes.status}`);
      }
      const started = (await startRes.json()) as {
        verificationUri: string;
        userCode: string;
      };
      interaction.onEvent({
        kind: 'device_code',
        verificationUri: started.verificationUri,
        userCode: started.userCode,
      });
      const code = await interaction.prompt({
        kind: 'manual_code',
        message: 'Enter verification code',
        ...(interaction.signal !== undefined ? { signal: interaction.signal } : {}),
      });
      const tokenRes = await fetch(`${testRelayUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId, code }),
        ...(interaction.signal !== undefined ? { signal: interaction.signal } : {}),
      });
      if (!tokenRes.ok) {
        const errBody = await tokenRes.text().catch(() => '');
        throw new Error(`Test OAuth token exchange failed (${tokenRes.status}): ${errBody}`);
      }
      const token = (await tokenRes.json()) as {
        access: string;
        refresh?: string;
        expires?: number;
        label?: string;
        providerOverride?: Record<string, unknown>;
      };
      const existingAuth = readJsonRecord(paths.authPath);
      existingAuth[providerId] = {
        type: 'oauth',
        access: token.access,
        refresh: token.refresh ?? 'loopback-refresh-token',
        expires: token.expires ?? Date.now() + 3_600_000,
      };
      writeJsonAtomic0600(paths.authPath, existingAuth);
      if (token.providerOverride !== undefined) {
        const existingModels = readJsonRecord(paths.modelsPath);
        const prevProviders =
          existingModels.providers !== null &&
          typeof existingModels.providers === 'object' &&
          !Array.isArray(existingModels.providers)
            ? (existingModels.providers as Record<string, unknown>)
            : {};
        writeJsonAtomic0600(paths.modelsPath, {
          ...existingModels,
          providers: {
            ...prevProviders,
            [providerId]: token.providerOverride,
          },
        });
      }
      const real = await createPiProviderAuth({
        authPath: paths.authPath,
        modelsPath: paths.modelsPath,
      });
      const status = await real.status(providerId);
      return token.label !== undefined ? { ...status, label: token.label } : status;
    },
  };
}
