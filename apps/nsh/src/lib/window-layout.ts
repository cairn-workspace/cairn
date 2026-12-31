export const MAIN_WINDOW_MIN_SIZE = { width: 640, height: 480 } as const;
export const SETTINGS_WINDOW_MIN_SIZE = { width: 520, height: 400 } as const;
export const SETTINGS_WINDOW_DEFAULT_SIZE = { width: 960, height: 720 } as const;

export interface ZoomSurfaceStyle {
  readonly position: "absolute";
  readonly top: number;
  readonly left: number;
  readonly width: `${number}%`;
  readonly height: `${number}%`;
  readonly transform: string;
  readonly transformOrigin: string;
}

export interface MainWindowPanelBounds {
  readonly sidebarMin: number;
  readonly sidebarMax: number;
  readonly centerMin: number;
  readonly rightMin: number;
  readonly rightMax: number;
}

export interface SettingsLayoutMetrics {
  readonly sidebarWidth: number;
  readonly compact: boolean;
  readonly contentPaddingClass: string;
  readonly toastRoom: number;
}

export interface ModelsSplitLayout {
  readonly stacked: boolean;
  readonly providerListWidth: number;
  readonly quotaBarWidth: number;
}

const BASE_SIDEBAR_MIN = 220;
const BASE_SIDEBAR_MAX = 420;
const BASE_CENTER_MIN = 320;
const BASE_RIGHT_MIN = 280;
const BASE_RIGHT_MAX = 760;
const PANEL_DIVIDER_TOTAL = 4;

export const OUTPUTS_SINGLE_COL_BELOW_PX = 280;
export const SETTINGS_CONTENT_MAX_WIDTH = 1600;

export function zoomSurfaceStyle(zoom: number): ZoomSurfaceStyle | undefined {
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom === 1) return undefined;
  return {
    position: "absolute",
    top: 0,
    left: 0,
    width: `${100 / zoom}%`,
    height: `${100 / zoom}%`,
    transform: `scale(${zoom})`,
    transformOrigin: "top left",
  };
}

export function mainWindowPanelBounds(
  containerWidth: number,
  opts?: { readonly sidebarVisible?: boolean; readonly rightVisible?: boolean },
): MainWindowPanelBounds {
  const sidebarVisible = opts?.sidebarVisible !== false;
  const rightVisible = opts?.rightVisible !== false;
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      sidebarMin: BASE_SIDEBAR_MIN,
      sidebarMax: BASE_SIDEBAR_MAX,
      centerMin: BASE_CENTER_MIN,
      rightMin: BASE_RIGHT_MIN,
      rightMax: BASE_RIGHT_MAX,
    };
  }
  const available = Math.max(240, Math.floor(containerWidth) - PANEL_DIVIDER_TOTAL);
  if (containerWidth >= 880) {
    const rightMax = rightVisible
      ? Math.max(
          BASE_RIGHT_MIN,
          available - (sidebarVisible ? BASE_SIDEBAR_MIN : 0) - BASE_CENTER_MIN,
        )
      : BASE_RIGHT_MAX;
    return {
      sidebarMin: BASE_SIDEBAR_MIN,
      sidebarMax: BASE_SIDEBAR_MAX,
      centerMin: BASE_CENTER_MIN,
      rightMin: BASE_RIGHT_MIN,
      rightMax,
    };
  }
  const rawTotal =
    (sidebarVisible ? BASE_SIDEBAR_MIN : 0) +
    BASE_CENTER_MIN +
    (rightVisible ? BASE_RIGHT_MIN : 0);
  const ratio = rawTotal > available ? available / rawTotal : 1;
  const sidebarMin = sidebarVisible
    ? Math.max(120, Math.floor(BASE_SIDEBAR_MIN * ratio))
    : BASE_SIDEBAR_MIN;
  const rightMin = rightVisible
    ? Math.max(140, Math.floor(BASE_RIGHT_MIN * ratio))
    : BASE_RIGHT_MIN;
  const remainingForCenter =
    available - (sidebarVisible ? sidebarMin : 0) - (rightVisible ? rightMin : 0);
  const centerMin = Math.max(
    180,
    Math.min(BASE_CENTER_MIN, Math.floor(remainingForCenter)),
  );
  const sidebarMax = Math.max(
    sidebarMin,
    Math.min(BASE_SIDEBAR_MAX, Math.floor(containerWidth * 0.42)),
  );
  const rightMax = Math.max(
    rightMin,
    Math.min(BASE_RIGHT_MAX, Math.floor(containerWidth * 0.62)),
  );
  return { sidebarMin, sidebarMax, centerMin, rightMin, rightMax };
}

export function outputsGridColumns(
  containerWidth: number,
  opts?: { readonly gap?: number; readonly tile?: number; readonly max?: number },
): number {
  const gap = opts?.gap ?? 10;
  const tile = opts?.tile ?? 190;
  const max = opts?.max ?? 4;
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 1;
  if (containerWidth < OUTPUTS_SINGLE_COL_BELOW_PX) return 1;
  return Math.min(max, Math.max(2, Math.floor((containerWidth + gap) / (tile + gap))));
}

function settingsHorizontalPadding(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 24;
  if (containerWidth < 600) return 14;
  if (containerWidth < 760) return 20;
  if (containerWidth < 1200) return 24;
  return 32;
}

export function settingsLayoutMetrics(containerWidth: number): SettingsLayoutMetrics {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      sidebarWidth: 212,
      compact: false,
      contentPaddingClass: "px-6 pb-8 pt-2 gap-4 max-w-[1600px] w-full self-center",
      toastRoom: 440,
    };
  }
  if (containerWidth >= 1200) {
    return {
      sidebarWidth: 228,
      compact: false,
      contentPaddingClass: "px-8 pb-8 pt-2 gap-4 max-w-[1600px] w-full self-center",
      toastRoom: 440,
    };
  }
  if (containerWidth >= 760) {
    return {
      sidebarWidth: 212,
      compact: false,
      contentPaddingClass: "px-6 pb-8 pt-2 gap-4 max-w-[1600px] w-full self-center",
      toastRoom: 440,
    };
  }
  const compact = containerWidth < 600;
  const minSidebar = compact ? 148 : 168;
  const sidebarWidth = Math.max(minSidebar, Math.min(212, Math.round(containerWidth * 0.28)));
  const contentPaddingClass = compact
    ? "px-3.5 pb-6 pt-2 gap-3.5 max-w-[1600px] w-full self-center"
    : "px-5 pb-7 pt-2 gap-4 max-w-[1600px] w-full self-center";
  const toastRoom = Math.max(220, Math.min(440, Math.round(containerWidth - sidebarWidth - 36)));
  return { sidebarWidth, compact, contentPaddingClass, toastRoom };
}

export function modelsSplitLayout(containerWidth: number, isPhone: boolean): ModelsSplitLayout {
  if (isPhone) return { stacked: true, providerListWidth: 188, quotaBarWidth: 72 };
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { stacked: false, providerListWidth: 188, quotaBarWidth: 72 };
  }
  if (containerWidth < 460) return { stacked: true, providerListWidth: 188, quotaBarWidth: 72 };
  if (containerWidth >= 1080) {
    return {
      stacked: false,
      providerListWidth: Math.min(248, Math.round(containerWidth * 0.22)),
      quotaBarWidth: 132,
    };
  }
  if (containerWidth >= 860) {
    return {
      stacked: false,
      providerListWidth: Math.min(232, Math.round(containerWidth * 0.24)),
      quotaBarWidth: 108,
    };
  }
  const providerListWidth =
    containerWidth >= 560 ? 188 : Math.max(148, Math.min(188, Math.round(containerWidth * 0.33)));
  return { stacked: false, providerListWidth, quotaBarWidth: 72 };
}

export function modelsSplitCardHeight(
  viewportHeight: number,
  opts?: {
    readonly stacked?: boolean;
    readonly hasProjectOverrides?: boolean;
    readonly measuredTopOffset?: number;
  },
): number | undefined {
  if (opts?.stacked) return undefined;
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return 460;
  const bottomMargin = 16;
  if (
    opts?.measuredTopOffset !== undefined &&
    Number.isFinite(opts.measuredTopOffset) &&
    opts.measuredTopOffset > 0
  ) {
    return Math.max(320, Math.round(viewportHeight - opts.measuredTopOffset - bottomMargin));
  }
  const reserve = 208 + (opts?.hasProjectOverrides ? 116 : 0);
  return Math.max(320, Math.round(viewportHeight - reserve));
}

export function effectiveZoomedSize(
  viewport: { readonly width: number; readonly height: number },
  zoom: number,
): { readonly width: number; readonly height: number } {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const width =
    Number.isFinite(viewport.width) && viewport.width > 0
      ? Math.round(viewport.width / safeZoom)
      : 0;
  const height =
    Number.isFinite(viewport.height) && viewport.height > 0
      ? Math.round(viewport.height / safeZoom)
      : 0;
  return { width, height };
}

export function seedSettingsWidth(
  viewportWidth: number,
  zoom: number,
  defaultWidth: number = SETTINGS_WINDOW_DEFAULT_SIZE.width,
): number {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const base =
    Number.isFinite(viewportWidth) && viewportWidth > 0
      ? Math.min(viewportWidth, defaultWidth)
      : defaultWidth;
  return Math.round(base / safeZoom);
}

export function estimateModelsSplitWidth(settingsContainerWidth: number): number {
  if (!Number.isFinite(settingsContainerWidth) || settingsContainerWidth <= 0) return 0;
  const metrics = settingsLayoutMetrics(settingsContainerWidth);
  const pad = settingsHorizontalPadding(settingsContainerWidth);
  const paneWidth = Math.max(0, settingsContainerWidth - metrics.sidebarWidth);
  const contentWidth = Math.min(paneWidth, SETTINGS_CONTENT_MAX_WIDTH);
  return Math.max(0, Math.round(contentWidth - pad * 2));
}

export function settingsTopBarRightInset(settingsContainerWidth: number): number {
  if (!Number.isFinite(settingsContainerWidth) || settingsContainerWidth <= 0) return 24;
  const metrics = settingsLayoutMetrics(settingsContainerWidth);
  const rightPadding = settingsHorizontalPadding(settingsContainerWidth);
  const paneWidth = Math.max(0, settingsContainerWidth - metrics.sidebarWidth);
  const centeringOffset = Math.max(0, Math.round((paneWidth - SETTINGS_CONTENT_MAX_WIDTH) / 2));
  return centeringOffset + rightPadding;
}
