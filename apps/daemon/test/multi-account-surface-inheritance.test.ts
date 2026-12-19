import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { accountDirFor, OAR_HARNESS_CONFIG_LOCATIONS } from '@cairn/oar-runtime';
import {
  isRunnerOnlyAccountVendor,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarRunnerAccountVendor,
} from '@cairn/shared';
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
  return hostHome;
}

interface EffectiveVendorSurface {
  readonly skillDirs: readonly string[];
  readonly instructionPaths: readonly string[];
  readonly mcpConfigPath: string;
  readonly hostMcpPath: string;
  readonly historyDir?: string;
  readonly hostHistoryDir?: string;
  readonly historyFileName?: string;
}

function resolveEffectiveSurface(
  vendor: OarRunnerAccountVendor,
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
        mcpConfigPath: env.CLAUDE_CONFIG_DIR
          ? join(env.CLAUDE_CONFIG_DIR, '.claude.json')
          : join(fakeHostHome, '.claude.json'),
        hostMcpPath: join(fakeHostHome, '.claude.json'),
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
        mcpConfigPath: join(base, 'config.toml'),
        hostMcpPath: join(fakeHostHome, '.codex', 'config.toml'),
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
        mcpConfigPath: join(base, 'antigravity', 'mcp_config.json'),
        hostMcpPath: join(fakeHostHome, '.gemini', 'antigravity', 'mcp_config.json'),
        historyDir: join(base, 'antigravity-cli', 'conversations'),
        hostHistoryDir: join(fakeHostHome, '.gemini', 'antigravity-cli', 'conversations'),
        historyFileName: 'conv-1.db',
      };
    }
    case 'codebuddy': {
      const base = env.CODEBUDDY_CONFIG_DIR ?? join(fakeHostHome, '.codebuddy');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
        mcpConfigPath: join(base, 'mcp.json'),
        hostMcpPath: join(fakeHostHome, '.codebuddy', 'mcp.json'),
      };
    }
    case 'opencode': {
      const configRoot = env.XDG_CONFIG_HOME ?? join(fakeHostHome, '.config');
      const base = join(configRoot, 'opencode');
      const jsoncPath = join(base, 'opencode.jsonc');
      const jsonPath = join(base, 'opencode.json');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
        mcpConfigPath: existsSync(jsoncPath) ? jsoncPath : jsonPath,
        hostMcpPath: join(fakeHostHome, '.config', 'opencode', 'opencode.json'),
      };
    }
    case 'devin': {
      const homeBase = env.HOME ?? fakeHostHome;
      const base = join(homeBase, '.devin');
      return {
        skillDirs: [join(base, 'skills')],
        instructionPaths: [join(base, 'AGENTS.md')],
        mcpConfigPath: join(base, 'mcp.json'),
        hostMcpPath: join(fakeHostHome, '.devin', 'mcp.json'),
      };
    }
  }
}

function seedAccountCredentialAndSettings(
  vendor: OarRunnerAccountVendor,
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
  }
}

function readIsolatedAccountCredentialTarget(
  vendor: OarRunnerAccountVendor,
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
    case 'opencode': {
      const p = join(acctDir, 'data', 'opencode', 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'devin': {
      const p = join(acctDir, 'data', 'devin', 'credentials.toml');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
  }
}

function readHostCredentialTarget(
  vendor: OarRunnerAccountVendor,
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
    case 'opencode': {
      const p = join(fakeHostHome, '.local', 'share', 'opencode', 'auth.json');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    case 'devin': {
      const p = join(fakeHostHome, '.local', 'share', 'devin', 'credentials.toml');
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
  }
}

const ISOLATED_ACCOUNT_VENDORS = OAR_RUNNER_ACCOUNT_VENDORS.filter(
  (vendor) => !isRunnerOnlyAccountVendor(vendor),
);

describe('multi-account surface inheritance across all runner account vendors', () => {
  for (const vendor of ISOLATED_ACCOUNT_VENDORS) {
    test(`${vendor}: isolates credentials while inheriting skills, global instructions, MCP, live MCP updates, shared history, and safe deletion`, async () => {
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
        mcpServers: [
          {
            id: 'mcp-1',
            slug: 'demo-mcp',
            label: 'Demo MCP',
            transport: 'http',
            url: 'https://mcp.example.com/sse',
            scope: 'global',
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
      const mcpBefore = readFileSync(surfaceA.mcpConfigPath, 'utf8');
      expect(mcpBefore).toContain('demo-mcp');
      expect(mcpBefore).toContain('https://mcp.example.com/sse');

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
        mcpServers: [
          {
            id: 'mcp-2',
            slug: 'mcp-next',
            label: 'Next MCP',
            transport: 'http',
            url: 'https://next.example.com/mcp',
            scope: 'global',
            enabled: true,
          },
        ],
        globalInstructions: {
          content: 'TEAM_GLOBAL_INVARIANT_MARKER\n',
          contentHash: 'h1',
          updatedAt: 2,
        },
      });

      const mcpAfterA = readFileSync(surfaceA.mcpConfigPath, 'utf8');
      expect(mcpAfterA).toContain('mcp-next');
      expect(mcpAfterA).toContain('https://next.example.com/mcp');
      expect(mcpAfterA).not.toContain('demo-mcp');
      seededA.verifyPreserved();

      expect(await mgr.deleteAccount(vendor, 'acct_a')).toBe(true);
      expect(existsSync(acctADir)).toBe(false);

      expect(
        readFileSync(join(fakeHostHome, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'),
      ).toContain('# Demo Skill');
      expect(readFileSync(join(fakeHostHome, '.agents', 'AGENTS.md'), 'utf8')).toContain(
        'TEAM_GLOBAL_INVARIANT_MARKER',
      );
      expect(readFileSync(surfaceA.hostMcpPath, 'utf8')).toContain('mcp-next');

      for (const skillDir of surfaceB.skillDirs) {
        expect(readFileSync(join(skillDir, 'demo-skill', 'SKILL.md'), 'utf8')).toContain(
          '# Demo Skill',
        );
      }
      for (const giPath of surfaceB.instructionPaths) {
        expect(readFileSync(giPath, 'utf8')).toContain('TEAM_GLOBAL_INVARIANT_MARKER');
      }
      const mcpAfterB = readFileSync(surfaceB.mcpConfigPath, 'utf8');
      expect(mcpAfterB).toContain('mcp-next');
      expect(mcpAfterB).not.toContain('demo-mcp');
      if (surfaceB.historyDir && surfaceA.historyFileName) {
        expect(readFileSync(join(surfaceB.historyDir, surfaceA.historyFileName), 'utf8')).toBe(
          `session-turn-${vendor}-1\n`,
        );
      }
    });
  }

  test('accounts created before convergeSkillsAndMcp inherit newly materialized skills, instructions, and MCP', async () => {
    const fakeHostHome = createFakeHostHome();
    const customCairnHome = mkdtempSync(join(tmpdir(), 'cairn-custom-home-'));
    tempDirs.push(customCairnHome);

    const mgr = new RunnerAccountsManager({
      home: customCairnHome,
      hostHome: fakeHostHome,
      disableHostProbes: true,
    });
    for (const vendor of ISOLATED_ACCOUNT_VENDORS) {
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
      mcpServers: [
        {
          id: 'mcp-early',
          slug: 'early-mcp',
          label: 'Early MCP',
          transport: 'http',
          url: 'https://early.example.com/mcp',
          scope: 'global',
          enabled: true,
        },
      ],
      globalInstructions: {
        content: 'EARLY_GLOBAL_MARKER\n',
        contentHash: 'h-early',
        updatedAt: 3,
      },
    });

    for (const vendor of ISOLATED_ACCOUNT_VENDORS) {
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
      expect(readFileSync(surface.mcpConfigPath, 'utf8')).toContain('early-mcp');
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

  test('doubao keeps one host sign-in: its account has no isolated directory env or surface', () => {
    const fakeHostHome = createFakeHostHome();
    const runnerHome = join(fakeHostHome, '.cairn');
    const mgr = new RunnerAccountsManager({
      home: runnerHome,
      hostHome: fakeHostHome,
      disableHostProbes: true,
    });
    mgr.ensureAccount('doubao', 'acct_1', 'Doubao');
    expect(mgr.resolveLaunchEnv('doubao', 'acct_1')?.env).toEqual({});
    expect(existsSync(join(accountDirFor(runnerHome, 'doubao', 'acct_1'), 'data'))).toBe(false);
  });
});
