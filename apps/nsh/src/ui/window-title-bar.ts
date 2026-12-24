export const DESKTOP_TITLE_BAR_HEIGHT = 52;

export const MACOS_TRAFFIC_LIGHT_OFFSET = { x: 19, y: 19 } as const;

export interface DesktopWindowTitleBar {
  readonly style: 'hidden';
  readonly height: number;
  readonly controlsOffset?: { readonly x: number; readonly y: number };
}

export function desktopWindowTitleBar(os: string): DesktopWindowTitleBar {
  if (os === 'macos') {
    return {
      style: 'hidden',
      height: DESKTOP_TITLE_BAR_HEIGHT,
      controlsOffset: { ...MACOS_TRAFFIC_LIGHT_OFFSET },
    };
  }
  return {
    style: 'hidden',
    height: DESKTOP_TITLE_BAR_HEIGHT,
  };
}
