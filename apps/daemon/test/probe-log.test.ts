import { describe, expect, it, vi } from 'vitest';
import {
  logHostLogin,
  logOnChange,
  probeCause,
} from '../src/engine/oar/runner-accounts/probe-log.js';

describe('engine/oar/runner-accounts/probe-log', () => {
  it('formats the last failure with whitespace collapsing, redaction, and 200-char cap', () => {
    expect(probeCause([])).toBe('');
    expect(probeCause(['first', '   \n\t  '])).toBe('');

    const redacted = probeCause([
      'ignored',
      'auth   failed\nwith  sk-ant-api03-secretvalue12345678901234567890',
    ]);
    expect(redacted.startsWith(': auth failed with ')).toBe(true);
    expect(redacted).not.toContain('secretvalue12345678901234567890');

    const long = probeCause(['x'.repeat(260)]);
    expect(long).toBe(`: ${'x'.repeat(200)}`);
  });

  it('deduplicates repeated answers in logOnChange and logHostLogin until state changes', () => {
    const seen = new Map<string, string>();
    const log = vi.fn();

    logOnChange(seen, 'k1', 'ok', log, 'line-1');
    logOnChange(seen, 'k1', 'ok', log, 'line-2');
    logOnChange(seen, 'k1', 'err', log, 'line-3');
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenNthCalledWith(1, 'line-1');
    expect(log).toHaveBeenNthCalledWith(2, 'line-3');

    const hostLog = vi.fn();
    const ctx = { log: hostLog, hostLoginLogged: new Map<'claude' | 'codex', string>() };
    logHostLogin(ctx, 'claude', 'signed-in');
    logHostLogin(ctx, 'claude', 'signed-in');
    logHostLogin(ctx, 'claude', 'signed-out');
    expect(hostLog).toHaveBeenCalledTimes(2);
    expect(hostLog).toHaveBeenNthCalledWith(1, '[accounts] claude host login signed-in');
    expect(hostLog).toHaveBeenNthCalledWith(2, '[accounts] claude host login signed-out');
  });
});
