export const PHONE_DRAWER_DEFAULT_WIDTH_RATIO = 0.82;
const PHONE_DRAWER_MAX_WIDTH_PT = 340;
const PHONE_DRAWER_SNAP_VELOCITY_PT_S = 350;
const PHONE_LOW_DISK_MIN_BUTTON_PT = 44;

export interface PhoneHomeChromeInput {
  initialRoute?: 'coordinator' | 'list';
  searchOpen: boolean;
  lowDiskBytes: number | null;
}

export interface PhoneHomeChromeState {
  initialPage: 'coordinator';
  showCoordinatorFooterPill: false;
  searchMode: 'icon_button' | 'system_search_field';
  showLowDiskCard: boolean;
  lowDiskCleanupButtonMinPt: number;
}

export interface PhoneLeftEdgeGestureInput {
  navDepth: number;
  drawerOpen: boolean;
}

export type PhoneLeftEdgeGestureAction = 'open_drawer' | 'nav_pop' | 'none';

export interface PhoneDrawerOptions {
  viewportWidth: number;
  widthRatio?: number;
}

export interface PhoneDrawerController {
  drawerWidth(): number;
  isOpen(): boolean;
  progress(): number;
  open(): void;
  close(): void;
  beginPan(): void;
  updatePan(deltaX: number): void;
  endPan(input: { velocityX: number }): void;
}

export function resolvePhoneHomeChrome(input: PhoneHomeChromeInput): PhoneHomeChromeState {
  return {
    initialPage: 'coordinator',
    showCoordinatorFooterPill: false,
    searchMode: input.searchOpen ? 'system_search_field' : 'icon_button',
    showLowDiskCard: input.lowDiskBytes !== null && input.lowDiskBytes > 0,
    lowDiskCleanupButtonMinPt: PHONE_LOW_DISK_MIN_BUTTON_PT,
  };
}

export function resolvePhoneLeftEdgeGesture(
  input: PhoneLeftEdgeGestureInput,
): PhoneLeftEdgeGestureAction {
  if (input.drawerOpen) return 'none';
  if (input.navDepth > 1) return 'nav_pop';
  return 'open_drawer';
}

export function createPhoneDrawerState(options: PhoneDrawerOptions): PhoneDrawerController {
  const ratio = options.widthRatio ?? PHONE_DRAWER_DEFAULT_WIDTH_RATIO;
  const width = Math.max(
    1,
    Math.min(PHONE_DRAWER_MAX_WIDTH_PT, Math.round(options.viewportWidth * ratio)),
  );
  let open = false;
  let progress = 0;
  let panOriginProgress = 0;

  return {
    drawerWidth: () => width,
    isOpen: () => open,
    progress: () => progress,
    open(): void {
      open = true;
      progress = 1;
    },
    close(): void {
      open = false;
      progress = 0;
    },
    beginPan(): void {
      panOriginProgress = open ? 1 : 0;
    },
    updatePan(deltaX: number): void {
      const next = panOriginProgress + deltaX / width;
      progress = Math.max(0, Math.min(1, next));
    },
    endPan(input: { velocityX: number }): void {
      if (input.velocityX >= PHONE_DRAWER_SNAP_VELOCITY_PT_S) {
        open = true;
      } else if (input.velocityX <= -PHONE_DRAWER_SNAP_VELOCITY_PT_S) {
        open = false;
      } else {
        open = progress >= 0.5;
      }
      progress = open ? 1 : 0;
    },
  };
}
