import { TOOL_NAMES } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { runServerCommand } from '../src/server-command.js';
import {
  type CairnDocsSearchHit,
  searchCairnDocs,
} from '../src/services/coordinator/cairn-docs-search.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('cairn_docs_search', () => {
  test('returns install documentation with public cairne.org URL for English install query', () => {
    const hits = searchCairnDocs({ query: 'install desktop app install.sh', lang: 'en', limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(5);
    const installHit = hits.find(
      (hit) => hit.path.includes('install') && hit.url?.startsWith('https://cairne.org/'),
    );
    expect(installHit).toBeDefined();
    expect(installHit?.title.length).toBeGreaterThan(0);
    expect(installHit?.heading.length).toBeGreaterThan(0);
    expect(installHit?.snippet.length).toBeGreaterThan(0);
    expect(installHit?.score).toBeGreaterThan(0);
  });

  test('returns mobile setup documentation for English mobile query', () => {
    const hits = searchCairnDocs({ query: 'Tailscale mobile access iPhone', lang: 'en', limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(
      hits.some(
        (hit) =>
          hit.path.includes('tailscale') ||
          hit.path.includes('iphone') ||
          hit.path.includes('remote-access'),
      ),
    ).toBe(true);
  });

  test('returns architecture documentation for architecture query', () => {
    const hits = searchCairnDocs({ query: 'SQLite WAL control plane architecture', lang: 'en' });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((hit) => hit.path.includes('architecture') || hit.path.includes('adr'))).toBe(
      true,
    );
  });

  test('returns Chinese documentation with zh-cn URL for Chinese query', () => {
    const hits = searchCairnDocs({ query: '安装 桌面应用', lang: 'zh', limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    const zhHit = hits.find(
      (hit) =>
        hit.path.startsWith('site/src/content/docs/zh-cn/') &&
        hit.path.includes('install') &&
        hit.url?.startsWith('https://cairne.org/zh-cn/'),
    );
    expect(zhHit).toBeDefined();
  });

  test('returns Chinese mobile remote approval guide for Chinese mobile query', () => {
    const hits = searchCairnDocs({ query: '手机 Tailscale 远程审批', lang: 'zh', limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((hit) => hit.path.startsWith('site/src/content/docs/zh-cn/'))).toBe(true);
  });

  test('indexes site/public/llms.txt with exact public URL', () => {
    const hits = searchCairnDocs({ query: 'CAIRNE cairne.eu disambiguation', limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    const llmsHit = hits.find((hit) => hit.path === 'site/public/llms.txt');
    expect(llmsHit).toBeDefined();
    expect(llmsHit?.url).toBe('https://cairne.org/llms.txt');
  });

  test('returns empty array for blank or unmatched queries', () => {
    expect(searchCairnDocs({ query: '' })).toEqual([]);
    expect(searchCairnDocs({ query: '   ' })).toEqual([]);
    expect(searchCairnDocs({ query: 'qzxyplughvbnm98765' })).toEqual([]);
  });

  test('respects limit parameter and keeps results sorted by descending score', () => {
    const hits = searchCairnDocs({ query: 'runner coordinator', limit: 3 });
    expect(hits.length).toBe(3);
    for (let i = 1; i < hits.length; i += 1) {
      expect(hits[i - 1]?.score).toBeGreaterThanOrEqual(hits[i]?.score ?? 0);
    }
  });

  test('registers cairn_docs_search as a read-only Coordinator MCP tool', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-docs-search-test',
      threadId: 'chief-docs-search-test',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const tool = tools.find((entry) => entry.name === TOOL_NAMES.cairnDocsSearch);
    expect(tool).toBeDefined();
    expect(tool?.name).toBe('cairn_docs_search');
    expect(tool?.alwaysLoad).toBe(false);

    const result = (await tool?.invoke({
      query: 'install desktop app',
      lang: 'en',
      limit: 2,
    })) as CairnDocsSearchHit[];
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBeGreaterThan(0);
    expect(result.length).toBeLessThanOrEqual(2);
    expect(result[0]?.path).toBeTruthy();
  });

  test('exposes docs-search subcommand on the server CLI', () => {
    let stdout = '';
    let stderr = '';
    const code = runServerCommand(
      ['docs-search', 'install', 'desktop', '--lang', 'en', '--limit', '2'],
      {
        env: {},
        writeOut: (text) => {
          stdout += text;
        },
        writeErr: (text) => {
          stderr += text;
        },
      },
    );
    expect(code, stderr).toBe(0);
    const parsed = JSON.parse(stdout) as CairnDocsSearchHit[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThanOrEqual(2);

    let errOut = '';
    const badCode = runServerCommand(['docs-search'], {
      env: {},
      writeOut: () => {},
      writeErr: (text) => {
        errOut += text;
      },
    });
    expect(badCode).toBe(1);
    expect(errOut).toContain('docs-search');
  });
});
