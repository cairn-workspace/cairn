import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertToolsMatchMcpTier,
  BROWSER_MCP_TOOL_NAMES,
  COORDINATOR_ONLY_TOOL_NAMES,
  MCP_TIER_POLICIES,
} from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { createOarHostTools } from '../src/engine/cli-worker-tools.js';
import type { DaemonConfig } from '../src/machine/config.js';
import { CUA_DRIVER_TOOL_SPECS } from '../src/machine/desktop/cua-driver-tool-specs.js';
import { statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';

describe('asymmetric MCP tiering contract (Worker)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Worker retains external connectors, browser MCP, and cua-driver desktop CUA tools while excluding coordinator-only tools', () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-worker-tiering-'));
    dirs.push(home);
    const paths = statePaths(home);
    const config: DaemonConfig = {
      home,
      serverUrl: 'http://127.0.0.1:8785',
      workspacesDir: join(home, 'workspaces'),
      name: 'worker-tiering-test',
      foreground: true,
      skillsDir: join(home, 'skills'),
      hookTimeoutMs: 5_000,
    };

    const machineTools = createMachineToolService({
      cairnHome: home,
      serverUrl: 'http://127.0.0.1:8785',
      profilesRoot: join(home, 'browser-profiles'),
      resolveInstall: () => ({
        install: {
          binary: '/usr/local/bin/agent-browser',
          chrome: '/usr/local/bin/chromium',
          profilesRoot: join(home, 'browser-profiles'),
        },
        unavailableReason: null,
      }),
      resolveDesktop: () => ({
        binary: '/usr/local/bin/cua-driver',
        platform: process.platform,
        unavailableReason: null,
      }),
    });

    const tools = createOarHostTools(
      config,
      paths,
      {
        cwd: home,
        sessionId: 'worker-tiering-session',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
      machineTools,
      {
        connectorTools: [
          {
            name: 'connector_github__get_issue',
            description: 'Read GitHub issue',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'connector_slack__post_message',
            description: 'Post Slack message',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    );

    const names = tools.map((tool) => tool.name);
    expect(MCP_TIER_POLICIES.worker.allowExternalConnectors).toBe(true);
    expect(MCP_TIER_POLICIES.worker.allowBrowserMcp).toBe(true);
    expect(MCP_TIER_POLICIES.worker.allowDesktopCua).toBe(true);

    expect(() => assertToolsMatchMcpTier('worker', names)).not.toThrow();

    expect(names).toContain('connector_github__get_issue');
    expect(names).toContain('connector_slack__post_message');

    for (const browserTool of BROWSER_MCP_TOOL_NAMES) {
      expect(names).toContain(browserTool);
    }

    for (const spec of CUA_DRIVER_TOOL_SPECS) {
      expect(names).toContain(spec.name);
    }

    for (const coordinatorTool of COORDINATOR_ONLY_TOOL_NAMES) {
      expect(names).not.toContain(coordinatorTool);
    }
  });
});
