import { Duplex } from 'node:stream';
import { isRecord } from '@cairn/shared';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import { type LiveAct, type LiveActKind, showLiveAct, watchLiveActs } from '../live-acts.js';

const DESKTOP = 'desktop';
const STATE_TOOL = 'get_agent_cursor_state';
const SIZE_TOOL = 'get_screen_size';

const ACT_OF_TOOL: Readonly<Record<string, LiveActKind>> = {
  list_apps: 'observe',
  list_windows: 'observe',
  get_window_state: 'observe',
  get_desktop_state: 'observe',
  verify_state: 'observe',
  click: 'click',
  double_click: 'click',
  right_click: 'click',
  invoke_menu: 'click',
  drag: 'drag',
  scroll: 'scroll',
  type_text: 'text',
  set_value: 'text',
  press_key: 'key',
  hotkey: 'key',
  launch_app: 'app',
  set_window_frame: 'app',
};
const ACTS_IN_STEPS: ReadonlySet<string> = new Set(['run_steps', 'run_script']);
const CUA_ACTS: ReadonlySet<string> = new Set([
  ...Object.values(ACT_OF_TOOL),
  'navigate',
  'transfer',
  'record',
  'system',
]);

type CallCua = (name: string, args: Record<string, unknown>) => Promise<unknown>;

interface Pointer {
  act: LiveActKind | null;
  place: { x: number; y: number } | null;
}

const structured = (result: unknown): Record<string, unknown> =>
  isRecord(result) && isRecord(result.structuredContent) ? result.structuredContent : {};

const movesThePointer = (args: Record<string, unknown>): boolean =>
  ['element_token', 'x', 'from_x'].some((name) => args[name] !== undefined);

export class DesktopActs {
  private screen: Promise<Record<string, unknown>> | null = null;

  constructor(private readonly call: CallCua) {}

  starting(tool: string, session: string, args: Record<string, unknown>): Promise<void> {
    const act = ACT_OF_TOOL[tool];
    if (act === undefined || movesThePointer(args)) return Promise.resolve();
    return this.show(session, () => act);
  }

  finished(tool: string, session: string, args: Record<string, unknown>): Promise<void> {
    const act = ACT_OF_TOOL[tool];
    if (act !== undefined && movesThePointer(args)) return this.show(session, () => act);
    if (ACTS_IN_STEPS.has(tool)) return this.show(session, (pointer) => pointer.act);
    return Promise.resolve();
  }

  private show(session: string, choose: (pointer: Pointer) => LiveActKind | null): Promise<void> {
    return showLiveAct(DESKTOP, async (): Promise<LiveAct | null> => {
      const pointer = await this.pointer(session).catch(
        (): Pointer => ({ act: null, place: null }),
      );
      const act = choose(pointer);
      return act === null ? null : { act, ...pointer.place };
    });
  }

  private async pointer(session: string): Promise<Pointer> {
    const state = structured(await this.call(STATE_TOOL, { session }));
    const playing = isRecord(state.visual_state) ? state.visual_state.requested_action : null;
    const act = typeof playing === 'string' && CUA_ACTS.has(playing) ? playing : null;
    const at = isRecord(state.position) ? state.position : {};
    this.screen ??= this.call(SIZE_TOOL, {}).then(structured);
    const { width, height } = await this.screen;
    const place = { x: Number(at.x) / Number(width), y: Number(at.y) / Number(height) };
    const onScreen = [place.x, place.y].every((v) => v >= 0 && v <= 1);
    return { act: act as LiveActKind | null, place: onScreen ? place : null };
  }
}

export function connectDesktopActs(signal: AbortSignal): ComputerScreenConnection {
  const stream = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const forget = watchLiveActs(DESKTOP, (act) => stream.push(`${JSON.stringify(act)}\n`));
  const close = () => void stream.destroy();
  signal.addEventListener('abort', close, { once: true });
  stream.once('close', () => {
    forget();
    signal.removeEventListener('abort', close);
  });
  return { stream, close };
}
