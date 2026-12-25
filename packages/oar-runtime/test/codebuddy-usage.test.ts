import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  extractCodebuddyCycleBounds,
  parseCodebuddyEnterpriseUsage,
  parseCodebuddyResourceSummary,
  queryCodebuddyInitializeAccount,
  readCodebuddyAccountUsage,
  resolveOarHarnessRuntime,
} from '../src/index.js';

const EXEC_INSTALL = {
  kind: 'available' as const,
  via: 'executable' as const,
  command: 'codebuddy',
};

describe('codebuddy quota usage probing', () => {
  it('registers accountUsage on the resolved codebuddy runtime', () => {
    const runtime = resolveOarHarnessRuntime('codebuddy');
    expect(typeof runtime.accountUsage).toBe('function');
  });

  it('aggregates personal packages into one account-scoped credits window so exhausted base credits do not falsely block when bonus credits remain', () => {
    const parsed = parseCodebuddyResourceSummary(
      {
        Packages: [
          {
            PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
            CycleTotalCapacity: '2000',
            CycleRemainCapacity: '0',
            CycleUsedCapacity: '2000',
          },
          {
            PackageCode: 'TCACA_code_028_NtpWi0jzXs',
            CycleTotalCapacity: '2000',
            CycleRemainCapacity: '0',
            CycleUsedCapacity: '2000',
          },
          {
            PackageCode: 'TCACA_code_007_nzdH5h4Nl0',
            CycleTotalCapacity: '1744',
            CycleRemainCapacity: '310.11000029',
            CycleUsedCapacity: '1433.88999971',
          },
        ],
        TotalCredits: '310.11000029',
        SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
        SubscriptionPackageName: '标准版',
        IsPaidUser: true,
      },
      {
        displayName: 'xmon',
        resetsAt: '2027-01-07T14:43:16.000Z' as never,
        durationMs: 2_678_399_000,
      },
    );

    expect(parsed.kind).toBe('available');
    if (parsed.kind !== 'available') return;
    expect(parsed.plan).toBe('标准版');
    expect(parsed.displayName).toBe('xmon');
    expect(parsed.rateLimited).toBe(false);
    expect(parsed.credits).toEqual({ available: true, balance: '310.11000029' });
    expect(parsed.windows).toHaveLength(1);
    const window = parsed.windows[0];
    expect(window?.id).toBe('credits');
    expect(window?.scope).toEqual({ kind: 'account' });
    expect(window?.usedRatio).toBeCloseTo((5744 - 310.11000029) / 5744, 5);
    expect(window?.resetsAt).toBe('2027-01-07T14:43:16.000Z');
    expect(window?.durationMs).toBe(2_678_399_000);
  });

  it('marks account rateLimited when all packages have zero remaining capacity', () => {
    const parsed = parseCodebuddyResourceSummary({
      Packages: [
        {
          PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
          CycleTotalCapacity: '2000',
          CycleRemainCapacity: '0',
          CycleUsedCapacity: '2000',
        },
      ],
      TotalCredits: '0',
      SubscriptionPackageName: '标准版',
    });

    expect(parsed.kind).toBe('available');
    if (parsed.kind !== 'available') return;
    expect(parsed.rateLimited).toBe(true);
    expect(parsed.credits).toEqual({ available: false, balance: '0' });
    expect(parsed.windows[0]?.usedRatio).toBe(1);
  });

  it('extracts cycle reset time and duration from matching paid package, falling back to latest valid DeductionEndTime', () => {
    const start1 = Date.UTC(2026, 11, 7, 14, 43, 17);
    const end1 = Date.UTC(2027, 0, 7, 14, 43, 16);
    const end2 = Date.UTC(2027, 1, 7, 14, 43, 16);

    const matched = extractCodebuddyCycleBounds(
      {
        Accounts: [
          {
            PackageCode: 'OTHER',
            DeductionStartTime: start1,
            DeductionEndTime: end2,
          },
          {
            PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
            DeductionStartTime: start1,
            DeductionEndTime: end1,
          },
        ],
      },
      'TCACA_code_002_AkiJS3ZHF5',
    );
    expect(matched.resetsAt).toBe(new Date(end1).toISOString());
    expect(matched.durationMs).toBe(end1 - start1);

    const fallback = extractCodebuddyCycleBounds(
      {
        Accounts: [
          { PackageCode: 'A', DeductionStartTime: start1, DeductionEndTime: end1 },
          { PackageCode: 'B', DeductionStartTime: start1, DeductionEndTime: end2 },
        ],
      },
      'MISSING',
    );
    expect(fallback.resetsAt).toBe(new Date(end2).toISOString());
    expect(fallback.durationMs).toBe(end2 - start1);
  });

  it('parses finite and unlimited enterprise usage responses', () => {
    const finite = parseCodebuddyEnterpriseUsage(
      {
        limitNum: 1000,
        credit: 250,
        cycleResetTime: '2027-01-01T00:00:00.000Z',
      },
      'corp-user',
    );
    expect(finite.kind).toBe('available');
    if (finite.kind !== 'available') return;
    expect(finite.plan).toBe('enterprise');
    expect(finite.displayName).toBe('corp-user');
    expect(finite.rateLimited).toBe(false);
    expect(finite.credits).toEqual({ available: true, balance: '750' });
    expect(finite.windows).toEqual([
      {
        id: 'credits',
        label: 'Credits',
        usedRatio: 0.25,
        resetsAt: '2027-01-01T00:00:00.000Z',
        scope: { kind: 'account' },
      },
    ]);

    const unlimited = parseCodebuddyEnterpriseUsage({ limit_num: -1, used_num: 42 }, 'corp-user');
    expect(unlimited.kind).toBe('available');
    if (unlimited.kind !== 'available') return;
    expect(unlimited.rateLimited).toBe(false);
    expect(unlimited.windows).toEqual([]);
    expect(unlimited.credits).toEqual({ available: true, unlimited: true });
  });

  it('short-circuits unsupported installation and CODEBUDDY_API_KEY without spawning CLI', async () => {
    const queryAccount = vi.fn();
    const unsupportedInstall = await readCodebuddyAccountUsage(
      { kind: 'available', via: 'node-module' } as never,
      undefined,
      { queryAccount },
    );
    expect(unsupportedInstall).toEqual({ kind: 'unsupported', reason: 'unsupported_installation' });
    expect(queryAccount).not.toHaveBeenCalled();

    const apiKeyMode = await readCodebuddyAccountUsage(
      EXEC_INSTALL,
      { env: { CODEBUDDY_API_KEY: 'sk-test-123' } },
      { queryAccount },
    );
    expect(apiKeyMode).toEqual({ kind: 'unsupported', reason: 'unsupported_auth_mode' });
    expect(queryAccount).not.toHaveBeenCalled();
  });

  it('maps null account, missing token, and HTTP 401 to reauth_required reasons', async () => {
    const unauth = await readCodebuddyAccountUsage(EXEC_INSTALL, undefined, {
      queryAccount: async () => null,
    });
    expect(unauth).toEqual({ kind: 'reauth_required', reason: 'not_authenticated' });

    const missingToken = await readCodebuddyAccountUsage(EXEC_INSTALL, undefined, {
      queryAccount: async () => ({ nickname: 'xmon' }),
    });
    expect(missingToken).toEqual({ kind: 'reauth_required', reason: 'credentials_missing' });

    const rejected = await readCodebuddyAccountUsage(EXEC_INSTALL, undefined, {
      queryAccount: async () => ({ token: 'tok-secret', nickname: 'xmon' }),
      fetchImpl: async () => new Response('unauthorized', { status: 401 }),
    });
    expect(rejected).toEqual({ kind: 'reauth_required', reason: 'credentials_rejected' });
  });

  it('reads personal summary and reset time, keeping summary when paid-packages fails', async () => {
    const start = Date.UTC(2026, 11, 7, 14, 43, 17);
    const end = Date.UTC(2027, 0, 7, 14, 43, 16);
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      });
      if (String(url).endsWith('/get-user-resource-summary')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              Packages: [
                {
                  PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                  CycleTotalCapacity: '2000',
                  CycleRemainCapacity: '500',
                  CycleUsedCapacity: '1500',
                },
              ],
              TotalCredits: '500',
              SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
              SubscriptionPackageName: '标准版',
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            Accounts: [
              {
                PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                DeductionStartTime: start,
                DeductionEndTime: end,
              },
            ],
          },
        }),
        { status: 200 },
      );
    });

    const result = await readCodebuddyAccountUsage(EXEC_INSTALL, undefined, {
      queryAccount: async () => ({ token: 'tok-personal', nickname: 'xmon' }),
      fetchImpl: fetchImpl as never,
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://copilot.tencent.com/billing/meter/get-user-resource-summary',
      'https://copilot.tencent.com/billing/meter/get-user-resource-paid-packages',
    ]);
    expect(calls[0]?.headers.authorization).toBe('Bearer tok-personal');
    expect(result.kind).toBe('available');
    if (result.kind !== 'available') return;
    expect(result.windows[0]?.usedRatio).toBe(0.75);
    expect(result.windows[0]?.resetsAt).toBe(new Date(end).toISOString());
    expect(result.windows[0]?.durationMs).toBe(end - start);

    const degraded = await readCodebuddyAccountUsage(EXEC_INSTALL, undefined, {
      queryAccount: async () => ({ token: 'tok-personal', nickname: 'xmon' }),
      fetchImpl: async (url: string | URL | Request) => {
        if (String(url).endsWith('/get-user-resource-summary')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                Packages: [
                  {
                    PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                    CycleTotalCapacity: '1000',
                    CycleRemainCapacity: '400',
                    CycleUsedCapacity: '600',
                  },
                ],
                SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                SubscriptionPackageName: '标准版',
              },
            }),
            { status: 200 },
          );
        }
        return new Response('server error', { status: 500 });
      },
    });
    expect(degraded.kind).toBe('available');
    if (degraded.kind !== 'available') return;
    expect(degraded.windows[0]?.usedRatio).toBe(0.6);
    expect(degraded.windows[0]?.resetsAt).toBeUndefined();
  });

  it('calls enterprise usage endpoint with X-Enterprise-Id and X-Tenant-Id headers', async () => {
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(String(url)).toBe(
        'https://copilot.tencent.com/billing/meter/get-enterprise-user-usage',
      );
      expect(headers.get('authorization')).toBe('Bearer tok-ent');
      expect(headers.get('x-enterprise-id')).toBe('ent_123');
      expect(headers.get('x-tenant-id')).toBe('ent_123');
      return new Response(JSON.stringify({ code: 0, data: { limit_num: 500, used_num: 125 } }), {
        status: 200,
      });
    });

    const result = await readCodebuddyAccountUsage(EXEC_INSTALL, undefined, {
      queryAccount: async () => ({
        token: 'tok-ent',
        nickname: 'corp',
        enterpriseId: 'ent_123',
      }),
      fetchImpl: fetchImpl as never,
    });
    expect(result.kind).toBe('available');
    if (result.kind !== 'available') return;
    expect(result.plan).toBe('enterprise');
    expect(result.windows[0]?.usedRatio).toBe(0.25);
  });

  it.skipIf(process.platform === 'win32')(
    'queryCodebuddyInitializeAccount returns null only for explicit account:null and rejects missing account or crash',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-cb-init-'));
      try {
        const writeCli = (name: string, body: string) => {
          const p = join(dir, name);
          writeFileSync(p, `#!/usr/bin/env node\n${body}\n`);
          chmodSync(p, 0o755);
          return p;
        };
        const loggedOutCli = writeCli(
          'cb-out',
          `let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  const i = buf.indexOf('\\n');
  if (i >= 0) {
    const req = JSON.parse(buf.slice(0, i));
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: req.request_id, subtype: 'success', response: { account: null } } }) + '\\n');
  }
});`,
        );
        const missingAccountCli = writeCli(
          'cb-missing',
          `let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  const i = buf.indexOf('\\n');
  if (i >= 0) {
    const req = JSON.parse(buf.slice(0, i));
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: req.request_id, subtype: 'success', response: {} } }) + '\\n');
  }
});`,
        );
        const crashCli = writeCli('cb-crash', 'process.exit(1);');

        expect(
          await queryCodebuddyInitializeAccount(
            loggedOutCli,
            process.env,
            1_000,
            new AbortController().signal,
          ),
        ).toBeNull();

        await expect(
          queryCodebuddyInitializeAccount(
            missingAccountCli,
            process.env,
            1_000,
            new AbortController().signal,
          ),
        ).rejects.toThrow();

        await expect(
          queryCodebuddyInitializeAccount(
            crashCli,
            process.env,
            1_000,
            new AbortController().signal,
          ),
        ).rejects.toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
