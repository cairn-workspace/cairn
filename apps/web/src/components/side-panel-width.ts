// The drawer's resting width (Rex drawer, S7); a dragged width persists under PANEL_WIDTH_STORAGE_KEY.
export const PANEL_WIDTH_DEFAULT = 360;
export const PANEL_WIDTH_MIN = 360;
export const PANEL_WIDTH_STEP = 16;
export const PANEL_WIDTH_STORAGE_KEY = 'cairn.side-panel-width';

const MAX_SHARE = 0.6;

export function panelWidthMax(viewport: number): number {
  return Math.max(PANEL_WIDTH_MIN, Math.floor(viewport * MAX_SHARE));
}

export function clampPanelWidth(width: number, viewport: number): number {
  return Math.min(panelWidthMax(viewport), Math.max(PANEL_WIDTH_MIN, Math.round(width)));
}

export function readPanelWidth(stored: string | null): number {
  const parsed = stored === null || stored === '' ? Number.NaN : Number(stored);
  return Number.isFinite(parsed) ? parsed : PANEL_WIDTH_DEFAULT;
}

export const DOCKED_THREAD_MIN = 440;
export const DOCKED_THREAD_MAX = 600;
export const CONVERSATION_MIN = 400;

export function dockedThreadLayout(
  rowWidth: number,
  panelWidth: number,
): { width: number; floating: boolean } {
  const room = rowWidth - panelWidth;
  const width = Math.min(DOCKED_THREAD_MAX, Math.max(DOCKED_THREAD_MIN, Math.round(room * 0.55)));
  return { width, floating: room - width < CONVERSATION_MIN };
}

export interface SidePanelLayoutResult {
  panelWidth: number;
  fullWidth: boolean;
  chatClass: string;
  chatInert: boolean;
  threadClass: string | null;
  panelHidden: boolean;
}

export function resolveSidePanelLayout(input: {
  pane: string | null;
  width: number;
  wide: boolean;
  maximized: boolean;
  focus: 'chat' | 'panel';
  threadBeside: boolean;
}): SidePanelLayoutResult {
  if (input.pane === null) {
    return {
      panelWidth: input.width,
      fullWidth: false,
      chatClass: '',
      chatInert: false,
      threadClass: null,
      panelHidden: true,
    };
  }
  const thread = input.threadBeside && input.wide;
  if (input.maximized) {
    return {
      panelWidth: input.width,
      fullWidth: true,
      chatClass: 'invisible pointer-events-none',
      chatInert: true,
      threadClass: thread ? 'hidden' : null,
      panelHidden: false,
    };
  }
  if (!input.wide && input.pane === 'artifact') {
    const panelFocused = input.focus === 'panel';
    return {
      panelWidth: input.width,
      fullWidth: panelFocused,
      chatClass: panelFocused ? 'invisible pointer-events-none' : '',
      chatInert: panelFocused,
      threadClass: null,
      panelHidden: input.focus === 'chat',
    };
  }
  return {
    panelWidth: input.width,
    fullWidth: false,
    chatClass: thread ? 'hidden' : '',
    chatInert: thread,
    threadClass: thread ? '' : null,
    panelHidden: false,
  };
}
