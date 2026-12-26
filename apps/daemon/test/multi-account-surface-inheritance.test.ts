import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  accountDirFor,
  OAR_HARNESS_CONFIG_LOCATIONS,
  vendorHasAccountDirectoryEnv,
} from '@cairn/oar-runtime';
import { OAR_HARNESS_ACCOUNT_VENDORS, type OarHarnessAccountVendor } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';
import { convergeSkillsAndMcp } from '../src/skills-mcp-sync.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeHostHome(): string {
  const hostHome = mkdtempSync(join(tmpdir(), 'cairn-multi-acct-surface-'));
  tempDirs.push(hostHome);
  mkdirSync(join(hostHome, '.claude'), { recursive: true });
  mkdirSync(join(hostHome, '.codex'), { recursive: true });
  mkdirSync(join(hostHome, '.gemini', 'antigravity'), { recursive: true });
  mkdirSync(join(hostHome, '.devin'), { recursive: true });
  mkdirSync(join(hostHome, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(hostHome, '.codebuddy'), { recursive: true });
  mkdirSync(join(hostHome, '.grok'), { recursive: true });
  return hostHome;
}

interface EffectiveVendorSurface {
  readonly skillDirs: readonly string[];
  readonly instructionPaths: readonly string[];
  readonly historyDir?: string;
  readonly hostHistoryDir?: string;
  readonly historyFileName?: string;
}

function resolveEffectiveSurface(
  vendor: OarHarnessAccountVendor,
  env: Readonly<Record<string, string | undefined>>,
  fakeHostHome: string,
): EffectiveVendorSurface {
  const loc = OAR_HARNESS_CONFIG_LOCATIONS[vendor];
  expect(loc.skillDirs.length).toBeGreaterThan(0);
  expect(loc.mcpConfigPaths.length).toBeGreaterThan(0);
  expect(loc.globalInstructionPaths.length).toBeGreaterThan(0);

  switch (vendor) {
    case 'claude': {
      const base = env.CLAUDE_CONFIG_DIR ?? join(fakeHostHome, '.claude');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'CLAUDE.md')],
        historyDir: join(base, 'projects'),
        hostHistoryDir: join(fakeHostHome, '.claude', 'projects'),
        historyFileName: 'sess-1.jsonl',
      };
    }
    case 'codex': {
      const base = env.CODEX_HOME ?? join(fakeHostHome, '.codex');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
        historyDir: join(base, 'sessions'),
        hostHistoryDir: join(fakeHostHome, '.codex', 'sessions'),
        historyFileName: 'sess-1.jsonl',
      };
    }
    case 'antigravity': {
      const base = env.GEMINI_HOME ?? join(fakeHostHome, '.gemini');
      return {
        skillDirs: [join(base, 'antigravity', 'skills'), join(base, 'skills')],
        instructionPaths: [join(base, 'GEMINI.md'), join(base, 'AGENTS.md')],
        historyDir: join(base, 'antigravity-cli', 'conversations'),
        hostHistoryDir: join(
          fakeHostHome,
          '.cairn',
          'accounts',
          'antigravity',
          '_shared',
          'conversations',
        ),
        historyFileName: 'conv-1.db',
      };
    }
    case 'codebuddy': {
      const base = env.CODEBUDDY_CONFIG_DIR ?? join(fakeHostHome, '.codebuddy');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'grok': {
      const base = env.GROK_HOME ?? join(fakeHostHome, '.grok');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'opencode': {
      const configRoot = env.XDG_CONFIG_HOME ?? join(fakeHostHome, '.config');
      const base = join(configRoot, 'opencode');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'devin': {
      const homeBase = env.HOME ?? fakeHostHome;
      const base = join(homeBase, '.devin');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'qwen': {
      const base = env.QWEN_HOME ?? join(fakeHostHome, '.qwen');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'kimi': {
      const base = env.KIMI_CODE_HOME ?? join(fakeHostHome, '.kimi-code');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'qoder': {
      const base = env.QODER_HOME ?? join(fakeHostHome, '.qoder');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'factory': {
      const homeBase = env.FACTORY_HOME_OVERRIDE ?? fakeHostHome;
      const base = join(homeBase, '.factory');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
    case 'cursor':
    case 'minimax-code': {
      const base = join(fakeHostHome, vendor === 'cursor' ? '.cursor' : '.minimax');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
      };
    }
  }
}

function seedAccountCredentialAndSettings(
  vendor: OarHarnessAccountVendor,
  acctDir: string,
  secretMarker: string,
): { readonly filePath: string; readonly verifyPreserved: () => void } {
  switch (vendor) {
    case 'claude': {
      const credPath = join(acctDir, '.credentials.json');
      writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { accessToken: secretMarker } }));
      const claudeJsonPath = join(acctDir, '.claude.json');
      const existing = existsSync(claudeJsonPath)
        ? (JSON.parse(readFileSync(claudeJsonPath, 'utf8')) as Record<string, unknown>)
        : {};
      writeFileSync(
        claudeJsonPath,
        JSON.stringify({ ...existing, oauthAccount: { accountUuid: `${secretMarker}-uuid` } }),
      );
      return {
        filePath: credPath,
        verifyPreserved: () => {
          expect(readFileSync(credPath, 'utf8')).toContain(secretMarker);
          const parsed = JSON.parse(readFileSync(claudeJsonPath, 'utf8')) as Record<
            string,
            unknown
          >;
          expect(parsed.oauthAccount).toEqual({ accountUuid: `${secretMarker}-uuid` });
        },
      };
    }
    case 'codex': {
      const authPath = join(acctDir, 'auth.json');
      writeFileSync(authPath, JSON.stringify({ tokens: { access_token: secretMarker } }));
      const tomlPath = join(acctDir, 'config.toml');
      const existingToml = existsSync(tomlPath) ? readFileSync(tomlPath, 'utf8') : '';
      writeFileSync(tomlPath, `model = "gpt-5-${secretMarker}"\n\n${existingToml}`);
      return {
        filePath: authPath,
        verifyPreserved: () => {
          expect(readFileSync(authPath, 'utf8')).toContain(secretMarker);
          expect(readFileSync(tomlPath, 'utf8')).toContain(`model = "gpt-5-${secretMarker}"`);
        },
      };
    }
    case 'antigravity': {
      const tokenPath = join(
        acctDir,
        '.gemini',
        'antigravity-cli',
        'antigravity-oauth-token-unified',
      );
      mkdirSync(dirname(tokenPath), { recursive: true });
      writeFileSync(tokenPath, JSON.stringify({ access_token: secretMarker }));
      return {
        filePath: tokenPath,
        verifyPreserved: () => {
          expect(readFileSync(tokenPath, 'utf8')).toContain(secretMarker);
        },
      };
    }
    case 'codebuddy': {
      const settingsPath = join(acctDir, 'settings.json');
      writeFileSync(settingsPath, JSON.stringify({ token: secretMarker }));
      return {
        filePath: settingsPath,
        verifyPreserved: () => {
          expect(readFileSync(settingsPath, 'utf8')).toContain(secretMarker);
        },
      };
    }
    case 'grok': {
      const authPath = join(acctDir, 'auth.json');
      writeFileSync(authPath, JSON.stringify({ accessToken: secretMarker }));
      return {
        filePath: authPath,
        verifyPreserved: () => {
          expect(readFileSync(authPath, 'utf8')).toContain(secretMarker);
        },
      };
    }
    case 'opencode': {
      const authPath = join(acctDir, 'data', 'opencode', 'auth.json');
      mkdirSync(dirname(authPath), { recursive: true });
      writeFileSync(authPath, JSON.stringify({ anthropic: { key: secretMarker } }));
      const ocJsonPath = join(acctDir, 'config', 'opencode', 'opencode.json');
      mkdirSync(dirname(ocJsonPath), { recursive: true });
      const existing = existsSync(ocJsonPath)
        ? (JSON.parse(readFileSync(ocJsonPath, 'utf8')) as Record<string, unknown>)
        : {};
      writeFileSync(ocJsonPath, JSON.stringify({ ...existing, theme: `theme-${secretMarker}` }));
      return {
        filePath: authPath,
        verifyPreserved: () => {
          expect(readFileSync(authPath, 'utf8')).toContain(secretMarker);
          const parsed = JSON.parse(readFileSync(ocJsonPath, 'utf8')) as Record<string, unknown>;
          expect(parsed.theme).toBe(`theme-${secretMarker}`);
        },
      };
    }
    case 'devin': {
      const credPath = join(acctDir, 'data', 'devin', 'credentials.toml');
      mkdirSync(dirname(credPath), { recursive: true });
      writeFileSync(credPath, `windsurf_api_key = "${secretMarker}"\n`);
      return {
        filePath: credPath,
        verifyPreserved: () => {
          expect(readFileSync(credPath, 'utf8')).toContain(secretMarker);
        },
      };
    }
    case 'cursor':
    case 'qwen':
    case 'kimi':
    case 'minimax-code':
    case 'qoder':
    case 'factory': {
      const credPath = join(acctDir, 'data', vendor, 'auth.json');
      mkdirSync(dirname(credPath), { recursive: true });
      writeFileSync(credPath, JSON.stringify({ accessToken: secretMarker }));
      return {
        filePath: credPath,
        verifyPreserved: () => {
          expect(readFileSync(credPath, 'utf8')).toContain(secretMarker);
        },
      };
    }
  }
}

function readIsolatedAccountCredentialTarget(
  vendor: OarHarnessAccountVendor,
  acctDir: string,
): string | null {
  switch (vendor) {
    case 'claude': {
      const p = join(acctDir, '.credentials.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'codex': {
      const p = join(acctDir, 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'antigravity': {
      const p = join(acctDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'codebuddy': {
      const p = join(acctDir, 'settings.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'grok': {
      const p = join(acctDir, 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'opencode': {
      const p = join(acctDir, 'data', 'opencode', 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'devin': {
      const p = join(acctDir, 'data', 'devin', 'credentials.toml');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'cursor':
    case 'qwen':
    case 'kimi':
    case 'minimax-code':
    case 'qoder':
    case 'factory': {
      const p = join(acctDir, 'data', vendor, 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
  }
}

function readHostCredentialTarget(
  vendor: OarHarnessAccountVendor,
  fakeHostHome: string,
): string | null {
  switch (vendor) {
    case 'claude': {
      const parts = [
        join(fakeHostHome, '.claude', '.credentials.json'),
        join(fakeHostHome, '.claude.json'),
      ]
        .filter((p) => existsSync(p))
        .map((p) => readFileSync(p, 'utf8'));
      return parts.length > 0 ? parts.join('\n') : null;
    }
    case 'codex': {
      const p = join(fakeHostHome, '.codex', 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'antigravity': {
      const p = join(fakeHostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'codebuddy': {
      const p = join(fakeHostHome, '.codebuddy', 'settings.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'grok': {
      const p = join(fakeHostHome, '.grok', 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'opencode': {
      const p = join(fakeHostHome, '.local', 'share', 'opencode', 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'devin': {
      const p = join(fakeHostHome, '.local', 'share', 'devin', 'credentials.toml');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'cursor':
    case 'qwen':
    case 'kimi':
    case 'minimax-code':
    case 'qoder':
    case 'factory': {
      const p = join(fakeHostHome, '.local', 'share', vendor, 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
  }
}

describe('multi-account surface inheritance across all runner account vendors', () => {
  for (const vendor of OAR_HARNESS_ACCOUNT_VENDORS.filter(vendorHasAccountDirectoryEnv)) {
    test(`${vendor}: isolates credentials while inheriting skills, global instructions, shared history, and safe deletion across re-converge`, async () => {
      const fakeHostHome = createFakeHostHome();
      const runnerHome = join(fakeHostHome, '.cairn');

      await convergeSkillsAndMcp({
        homeDir: fakeHostHome,
        machineId: 'm-test',
        skills: [
          {
            id: 'sk-1',
            slug: 'demo-skill',
            name: 'Demo',
            content: '# Demo Skill\n',
            enabled: true,
          },
        ],
        globalInstructions: {
          content: 'TEAM_GLOBAL_INVARIANT_MARKER\n',
          contentHash: 'h1',
          updatedAt: 1,
        },
      });

      const mgr = new RunnerAccountsManager({
        home: runnerHome,
        hostHome: fakeHostHome,
        disableHostProbes: true,
      });
      mgr.ensureAccount(vendor, 'acct_a', 'Account A');
      mgr.ensureAccount(vendor, 'acct_b', 'Account B');

      const launchA = mgr.resolveLaunchEnv(vendor, 'acct_a');
      const launchB = mgr.resolveLaunchEnv(vendor, 'acct_b');
      expect(launchA).not.toBeNull();
      expect(launchB).not.toBeNull();

      const envA = { HOME: fakeHostHome, ...launchA!.env };
      const envB = { HOME: fakeHostHome, ...launchB!.env };
      const acctADir = accountDirFor(runnerHome, vendor, 'acct_a');
      const acctBDir = accountDirFor(runnerHome, vendor, 'acct_b');

      const secretA = `SECRET_${vendor.toUpperCase()}_A`;
      const seededA = seedAccountCredentialAndSettings(vendor, acctADir, secretA);
      expect(readIsolatedAccountCredentialTarget(vendor, acctBDir) ?? '').not.toContain(secretA);
      expect(readHostCredentialTarget(vendor, fakeHostHome) ?? '').not.toContain(secretA);

      const surfaceA = resolveEffectiveSurface(vendor, envA, fakeHostHome);
      const surfaceB = resolveEffectiveSurface(vendor, envB, fakeHostHome);

      for (const skillDir of surfaceA.skillDirs) {
        expect(readFileSync(join(skillDir, 'demo-skill', 'SKILL.md'), 'utf8')).toContain(
          '# Demo Skill',
        );
      }
      for (const giPath of surfaceA.instructionPaths) {
        expect(readFileSync(giPath, 'utf8')).toContain('TEAM_GLOBAL_INVARIANT_MARKER');
      }

      if (
        surfaceA.historyDir &&
        surfaceB.historyDir &&
        surfaceA.hostHistoryDir &&
        surfaceA.historyFileName
      ) {
        const histPayload = `session-turn-${vendor}-1\n`;
        writeFileSync(join(surfaceA.historyDir, surfaceA.historyFileName), histPayload);
        expect(readFileSync(join(surfaceB.historyDir, surfaceA.historyFileName), 'utf8')).toBe(
          histPayload,
        );
        expect(readFileSync(join(surfaceA.hostHistoryDir, surfaceA.historyFileName), 'utf8')).toBe(
          histPayload,
        );
        if (vendor === 'antigravity') {
          expect(
            existsSync(
              join(
                fakeHostHome,
                '.gemini',
                'antigravity-cli',
                'conversations',
                surfaceA.historyFileName,
              ),
            ),
          ).toBe(false);
        }
      }

      await convergeSkillsAndMcp({
        homeDir: fakeHostHome,
        machineId: 'm-test',
        skills: [
          {
            id: 'sk-1',
            slug: 'demo-skill',
            name: 'Demo',
            content: '# Demo Skill\n',
            enabled: true,
          },
        ],
        globalInstructions: {
          content: 'TEAM_GLOBAL_INVARIANT_MARKER\n',
          contentHash: 'h1',
          updatedAt: 2,
        },
      });

      seededA.verifyPreserved();

      expect(await mgr.deleteAccount(vendor, 'acct_a')).toBe(true);
      expect(existsSync(acctADir)).toBe(false);

      expect(
        readFileSync(join(fakeHostHome, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'),
      ).toContain('# Demo Skill');
      expect(readFileSync(join(fakeHostHome, '.agents', 'AGENTS.md'), 'utf8')).toContain(
        'TEAM_GLOBAL_INVARIANT_MARKER',
      );

      for (const skillDir of surfaceB.skillDirs) {
        expect(readFileSync(join(skillDir, 'demo-skill', 'SKILL.md'), 'utf8')).toContain(
          '# Demo Skill',
        );
      }
      for (const giPath of surfaceB.instructionPaths) {
        expect(readFileSync(giPath, 'utf8')).toContain('TEAM_GLOBAL_INVARIANT_MARKER');
      }
      if (surfaceB.historyDir && surfaceA.historyFileName) {
        expect(readFileSync(join(surfaceB.historyDir, surfaceA.historyFileName), 'utf8')).toBe(
          `session-turn-${vendor}-1\n`,
        );
      }
    });
  }

  test('accounts created before convergeSkillsAndMcp inherit newly materialized skills and instructions', async () => {
    const fakeHostHome = createFakeHostHome();
    const customCairnHome = mkdtempSync(join(tmpdir(), 'cairn-custom-home-'));
    tempDirs.push(customCairnHome);

    const mgr = new RunnerAccountsManager({
      home: customCairnHome,
      hostHome: fakeHostHome,
      disableHostProbes: true,
    });
    for (const vendor of OAR_HARNESS_ACCOUNT_VENDORS.filter(vendorHasAccountDirectoryEnv)) {
      mgr.ensureAccount(vendor, 'acct_early', 'Early');
    }

    await convergeSkillsAndMcp({
      homeDir: fakeHostHome,
      cairnHomeDir: customCairnHome,
      machineId: 'm-early',
      skills: [
        {
          id: 'sk-early',
          slug: 'early-skill',
          name: 'Early Skill',
          content: '# Early Skill\n',
          enabled: true,
        },
      ],
      globalInstructions: {
        content: 'EARLY_GLOBAL_MARKER\n',
        contentHash: 'h-early',
        updatedAt: 3,
      },
    });

    for (const vendor of OAR_HARNESS_ACCOUNT_VENDORS.filter(vendorHasAccountDirectoryEnv)) {
      const launch = mgr.resolveLaunchEnv(vendor, 'acct_early');
      const surface = resolveEffectiveSurface(
        vendor,
        { HOME: fakeHostHome, ...launch!.env },
        fakeHostHome,
      );
      for (const skillDir of surface.skillDirs) {
        expect(readFileSync(join(skillDir, 'early-skill', 'SKILL.md'), 'utf8')).toContain(
          '# Early Skill',
        );
      }
      for (const giPath of surface.instructionPaths) {
        expect(readFileSync(giPath, 'utf8')).toContain('EARLY_GLOBAL_MARKER');
      }
    }
  });

  test('without hostHome, temp runner homes link _shared history inside home without inheriting hostHome', () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), 'cairn-no-host-home-'));
    tempDirs.push(isolatedHome);

    const mgr = new RunnerAccountsManager({
      home: isolatedHome,
      disableHostProbes: true,
    });
    for (const vendor of ['claude', 'codex', 'antigravity'] as const) {
      mgr.ensureAccount(vendor, 'acct_1', 'One');
      mgr.ensureAccount(vendor, 'acct_2', 'Two');
      mgr.resolveLaunchEnv(vendor, 'acct_1');
      mgr.resolveLaunchEnv(vendor, 'acct_2');
    }

    const claudeHist1 = join(
      accountDirFor(isolatedHome, 'claude', 'acct_1'),
      'projects',
      'c.jsonl',
    );
    const claudeHist2 = join(
      accountDirFor(isolatedHome, 'claude', 'acct_2'),
      'projects',
      'c.jsonl',
    );
    writeFileSync(claudeHist1, 'c1\n');
    expect(readFileSync(claudeHist2, 'utf8')).toBe('c1\n');
    expect(
      existsSync(join(isolatedHome, 'accounts', 'claude', '_shared', 'projects', 'c.jsonl')),
    ).toBe(true);
    expect(existsSync(join(accountDirFor(isolatedHome, 'claude', 'acct_1'), 'skills'))).toBe(false);

    const codexHist1 = join(accountDirFor(isolatedHome, 'codex', 'acct_1'), 'sessions', 's.jsonl');
    const codexHist2 = join(accountDirFor(isolatedHome, 'codex', 'acct_2'), 'sessions', 's.jsonl');
    writeFileSync(codexHist1, 's1\n');
    expect(readFileSync(codexHist2, 'utf8')).toBe('s1\n');
    expect(
      existsSync(join(isolatedHome, 'accounts', 'codex', '_shared', 'sessions', 's.jsonl')),
    ).toBe(true);

    const agyHist1 = join(
      accountDirFor(isolatedHome, 'antigravity', 'acct_1'),
      '.gemini',
      'antigravity-cli',
      'conversations',
      'a.pb',
    );
    const agyHist2 = join(
      accountDirFor(isolatedHome, 'antigravity', 'acct_2'),
      '.gemini',
      'antigravity-cli',
      'conversations',
      'a.pb',
    );
    writeFileSync(agyHist1, 'a1\n');
    expect(readFileSync(agyHist2, 'utf8')).toBe('a1\n');
    expect(
      existsSync(join(isolatedHome, 'accounts', 'antigravity', '_shared', 'conversations', 'a.pb')),
    ).toBe(true);
  });

  test('vendors without a directoryEnv keep one host sign-in with no isolated directory env or surface', () => {
    const fakeHostHome = createFakeHostHome();
    const runnerHome = join(fakeHostHome, '.cairn');
    const mgr = new RunnerAccountsManager({
      home: runnerHome,
      hostHome: fakeHostHome,
      disableHostProbes: true,
    });
    for (const vendor of ['doubao', 'cursor', 'minimax-code'] as const) {
      mgr.ensureAccount(vendor, 'acct_1', vendor);
      expect(mgr.resolveLaunchEnv(vendor, 'acct_1')?.env, vendor).toEqual({});
      expect(existsSync(join(accountDirFor(runnerHome, vendor, 'acct_1'), 'data')), vendor).toBe(
        false,
      );
    }
  });
});

test('baseVendorProbeEnv strips ambient API keys for P1 Coding Plan and subscription vendors (#6490)', async () => {
  const { baseVendorProbeEnv } = await import('../src/runtime/oar/runner-accounts/storage.js');
  const ambient = {
    PATH: '/usr/bin',
    CURSOR_API_KEY: 'cur_secret',
    DASHSCOPE_API_KEY: 'ds_secret',
    QWEN_API_KEY: 'qw_secret',
    OPENAI_API_KEY: 'oa_secret',
    KIMI_API_KEY: 'km_secret',
    MOONSHOT_API_KEY: 'ms_secret',
    MINIMAX_API_KEY: 'mm_secret',
    QODER_API_KEY: 'qd_secret',
    FACTORY_API_KEY: 'fc_secret',
  };
  expect(baseVendorProbeEnv('cursor', ambient).CURSOR_API_KEY).toBe('');
  expect(baseVendorProbeEnv('qwen', ambient).DASHSCOPE_API_KEY).toBe('');
  expect(baseVendorProbeEnv('qwen', ambient).QWEN_API_KEY).toBe('');
  expect(baseVendorProbeEnv('kimi', ambient).KIMI_API_KEY).toBe('');
  expect(baseVendorProbeEnv('kimi', ambient).MOONSHOT_API_KEY).toBe('');
  expect(baseVendorProbeEnv('minimax-code', ambient).MINIMAX_API_KEY).toBe('');
  expect(baseVendorProbeEnv('qoder', ambient).QODER_API_KEY).toBe('');
  expect(baseVendorProbeEnv('factory', ambient).FACTORY_API_KEY).toBe('');
  expect(baseVendorProbeEnv('kimi', ambient).PATH).toBe('/usr/bin');
});
