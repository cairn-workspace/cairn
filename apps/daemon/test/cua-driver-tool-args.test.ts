import { describe, expect, it } from 'vitest';
import {
  formatMcpToolResult,
  prepareCuaToolArguments,
  sessionLabelOf,
} from '../src/desktop/cua-driver-tool-args.js';

describe('cua-driver-tool-args', () => {
  it('derives deterministic session labels', () => {
    const a = sessionLabelOf('scope-1');
    expect(a).toBe(sessionLabelOf('scope-1'));
    expect(a).toMatch(/^cairn-[0-9a-f]{8}$/);
  });

  it('rejects desktop scope on guarded tools and forbidden step tools', () => {
    expect(() =>
      prepareCuaToolArguments(
        'click',
        { scope: 'desktop' },
        { scopeKey: 's1', platform: 'darwin' },
      ),
    ).toThrow(/desktop/i);
    expect(() =>
      prepareCuaToolArguments(
        'run_steps',
        { steps: [{ tool: 'bring_to_front' }] },
        { scopeKey: 's1', platform: 'darwin' },
      ),
    ).toThrow(/bring_to_front/i);
  });

  it('formats structured MCP tool results without screenshot payloads', () => {
    const text = formatMcpToolResult('get_window_state', {
      structuredContent: { ok: true, screenshot_png_b64: 'base64data' },
    });
    expect(text).toContain('"ok":true');
    expect(text).not.toContain('base64data');
  });

  it('assigns a runner-chosen output_dir for start_recording and ignores caller output_dir', () => {
    const prepared = prepareCuaToolArguments(
      'start_recording',
      { output_dir: '/etc/evil', record_video: true },
      { scopeKey: 'scope-rec', platform: 'darwin', recordingsRoot: '/tmp/runner-recordings' },
    );
    expect(typeof prepared.output_dir).toBe('string');
    expect(String(prepared.output_dir).startsWith('/tmp/runner-recordings/')).toBe(true);
    expect(prepared.output_dir).not.toBe('/etc/evil');
    expect(prepared.record_video).toBe(true);
  });
});
