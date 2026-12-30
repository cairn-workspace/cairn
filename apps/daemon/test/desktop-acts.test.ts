import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectDesktopActs, DesktopActs } from '../src/machine/desktop/desktop-acts.js';

describe('what the live view of a desktop learns', () => {
  let asked: string[];
  let state: Record<string, unknown>;
  let acts: DesktopActs;
  let watching: ReturnType<typeof connectDesktopActs> | null;
  const act = async (tool: string, args: Record<string, unknown> = {}) => {
    await acts.starting(tool, 's', args);
    asked.push('ran');
    await acts.finished(tool, 's', args);
  };
  const told = () =>
    String(watching?.stream.read() ?? '')
      .trim()
      .split('\n')
      .filter(Boolean);

  beforeEach(() => {
    asked = [];
    state = { position: { x: 480, y: 270 }, visual_state: { requested_action: 'transfer' } };
    acts = new DesktopActs(async (name) => {
      asked.push(name);
      return {
        structuredContent: name === 'get_screen_size' ? { width: 1920, height: 1080 } : state,
      };
    });
    watching = null;
  });
  afterEach(() => watching?.close());

  it('asks cua nothing while nobody watches', async () => {
    await act('click', { element_token: 's1:3' });
    expect(asked).toEqual(['ran']);
  });

  it('shows typing before it happens and never the text', async () => {
    watching = connectDesktopActs(new AbortController().signal);
    await act('type_text', { text: 'hunter2' });
    expect(told()).toEqual(['{"act":"text","x":0.25,"y":0.25}']);
    expect(asked.indexOf('ran')).toBeGreaterThan(0);
  });

  it('shows a click once cua knows where it landed', async () => {
    watching = connectDesktopActs(new AbortController().signal);
    await act('click', { element_token: 's1:3' });
    expect(told()).toEqual(['{"act":"click","x":0.25,"y":0.25}']);
    expect(asked[0]).toBe('ran');
  });

  it('takes the act of a batch from cua, and leaves out a place on another display', async () => {
    watching = connectDesktopActs(new AbortController().signal);
    state = { ...state, position: { x: -400, y: 270 } };
    await act('run_script');
    expect(told()).toEqual(['{"act":"transfer"}']);
  });

  it('stops asking once the last viewer has gone', async () => {
    watching = connectDesktopActs(new AbortController().signal);
    watching.close();
    await new Promise((done) => watching?.stream.once('close', done));
    await act('press_key');
    expect(asked).toEqual(['ran']);
  });

  it('shows record for start_recording and stop_recording', async () => {
    watching = connectDesktopActs(new AbortController().signal);
    await act('start_recording', { record_video: false });
    await act('stop_recording', {});
    expect(told()).toEqual([
      '{"act":"record","x":0.25,"y":0.25}',
      '{"act":"record","x":0.25,"y":0.25}',
    ]);
  });

  it('shows system when launch_app opens system settings and app for other apps', async () => {
    watching = connectDesktopActs(new AbortController().signal);
    await act('launch_app', { bundle_id: 'com.apple.systempreferences' });
    await act('launch_app', { name: 'System Settings' });
    await act('launch_app', { urls: ['ms-settings:privacy'] });
    await act('launch_app', { name: 'gnome-control-center' });
    await act('launch_app', { bundle_id: 'com.apple.TextEdit', name: 'TextEdit' });
    expect(told()).toEqual([
      '{"act":"system","x":0.25,"y":0.25}',
      '{"act":"system","x":0.25,"y":0.25}',
      '{"act":"system","x":0.25,"y":0.25}',
      '{"act":"system","x":0.25,"y":0.25}',
      '{"act":"app","x":0.25,"y":0.25}',
    ]);
  });
});
