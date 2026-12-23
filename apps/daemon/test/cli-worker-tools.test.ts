import { describe, expect, it } from 'vitest';
import { HostToolRejectedError, hostToolsRunnerCommand } from '../src/cli-worker-tools.js';

describe('cli-worker-tools', () => {
  it('constructs HostToolRejectedError with status, detail, and code', () => {
    const err = new HostToolRejectedError(403, 'FORBIDDEN', 'denied');
    expect(err.name).toBe('HostToolRejectedError');
    expect(err.status).toBe(403);
    expect(err.code).toBe('FORBIDDEN');
  });

  it('resolves hostToolsRunnerCommand with executable and mcp-bridge args', () => {
    const cmd = hostToolsRunnerCommand();
    expect(cmd.command.length).toBeGreaterThan(0);
    expect(cmd.args).toContain('mcp-bridge');
  });
});
