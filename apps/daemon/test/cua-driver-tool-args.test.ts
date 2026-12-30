import { describe, expect, it } from 'vitest';
import {
  formatMcpToolResult,
  prepareCuaToolArguments,
  sessionLabelOf,
} from '../src/machine/desktop/cua-driver-tool-args.js';

describe('cua-driver-tool-args', () => {
  it('derives deterministic session labels', () => {
    const a = sessionLabelOf('scope-1');
    expect(a).toBe(sessionLabelOf('scope-1'));
    expect(a).toMatch(/^cairn-[0-9a-f]{8}$/);
  });

  it('rejects desktop scope on guarded tools and still forbids move_cursor in steps', () => {
    expect(() =>
      prepareCuaToolArguments(
        'click',
        { scope: 'desktop' },
        { scopeKey: 's1', platform: 'darwin' },
      ),
    ).toThrow(/desktop/i);
    expect(() =>
      prepareCuaToolArguments(
        'move_cursor',
        { x: 10, y: 20 },
        { scopeKey: 's1', platform: 'darwin' },
      ),
    ).toThrow(/move_cursor/i);
    expect(() =>
      prepareCuaToolArguments(
        'run_steps',
        { steps: [{ tool: 'move_cursor' }] },
        { scopeKey: 's1', platform: 'darwin' },
      ),
    ).toThrow(/move_cursor/i);
  });

  it('defaults delivery_mode to background while allowing foreground_fallback and bring_to_front', () => {
    const clicked = prepareCuaToolArguments(
      'click',
      { element_token: 's1:1' },
      { scopeKey: 's1', platform: 'darwin' },
    );
    expect(clicked.delivery_mode).toBe('background');
    expect(clicked.foreground_fallback).toBe(true);

    const optOut = prepareCuaToolArguments(
      'click',
      { element_token: 's1:1', foreground_fallback: false },
      { scopeKey: 's1', platform: 'darwin' },
    );
    expect(optOut.delivery_mode).toBe('background');
    expect(optOut.foreground_fallback).toBe(false);

    const front = prepareCuaToolArguments(
      'bring_to_front',
      { pid: 42, window_id: 7 },
      { scopeKey: 's1', platform: 'darwin' },
    );
    expect(front.pid).toBe(42);
    expect(front.window_id).toBe(7);

    const steps = prepareCuaToolArguments(
      'run_steps',
      {
        steps: [
          { tool: 'bring_to_front', args: { pid: 42 } },
          { tool: 'click', args: { element_token: 's1:1', delivery_mode: 'foreground' } },
          { tool: 'type_text', args: { text: 'hi', foreground_fallback: false } },
        ],
      },
      { scopeKey: 's1', platform: 'darwin' },
    );
    expect(steps.delivery_mode).toBe('background');
    expect(steps.foreground_fallback).toBe(true);
    expect(steps.steps).toEqual([
      { tool: 'bring_to_front', args: { pid: 42 } },
      {
        tool: 'click',
        args: { element_token: 's1:1', delivery_mode: 'background', foreground_fallback: true },
      },
      { tool: 'type_text', args: { text: 'hi', foreground_fallback: false } },
    ]);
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
