import { describe, expect, test } from 'vitest';
import { parseReportedCapabilities } from '../src/records/machine-capabilities.js';

const OPS = {
  open: 'supported',
  prompt: 'supported',
  stream: 'supported',
  abort: 'supported',
  dispose: 'supported',
  resume: 'supported',
  appendSystemPrompt: 'supported',
  replaceSystemPrompt: 'supported',
  stdioHostTools: 'supported',
  httpHostToolsWithCredentials: 'supported',
  installation: 'supported',
  login: 'supported',
  accountUsage: 'supported',
  upgrade: 'supported',
} as const;

describe('parseReportedCapabilities element-by-element filtering (#7787)', () => {
  test('preserves valid runtimes and harnesses while silently dropping retired or unknown runtime entries', () => {
    const parsed = parseReportedCapabilities({
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'claude',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          probedAt: 1_750_000_000_000,
        },
        {
          runtime: 'retired-non-mcp-harness',
          installState: 'available',
          installable: false,
          authState: 'logged_out',
          probedAt: 1_750_000_000_000,
        },
      ],
      harnesses: [
        {
          runtime: 'codex',
          version: '1.0.0',
          probedAt: 1_750_000_000_000,
          operations: OPS,
        },
        {
          runtime: 'retired-non-mcp-harness',
          version: '1.0.0',
          probedAt: 1_750_000_000_000,
          operations: OPS,
        },
      ],
    });

    expect(parsed?.runtimes).toHaveLength(1);
    expect(parsed?.runtimes?.[0]?.runtime).toBe('claude');
    expect(parsed?.harnesses).toHaveLength(1);
    expect(parsed?.harnesses?.[0]?.runtime).toBe('codex');
  });
});
