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

/**
 * Resolves iOS home chrome per #6671:
 * - Always opens on the Coordinator conversation (never the list).
 * - Removes the redundant bottom "message the Coordinator" pill.
 * - Keeps search collapsed to a top-right icon button until pressed.
 * - Enforces finger-sized (44 pt) touch targets for the low-disk cleanup button.
 */
export function resolvePhoneHomeChrome(input: PhoneHomeChromeInput): PhoneHomeChromeState {
  return {
    initialPage: 'coordinator',
    showCoordinatorFooterPill: false,
    searchMode: input.searchOpen ? 'system_search_field' : 'icon_button',
    showLowDiskCard: input.lowDiskBytes !== null && input.lowDiskBytes > 0,
    lowDiskCleanupButtonMinPt: PHONE_LOW_DISK_MIN_BUTTON_PT,
  };
}

/**
 * Arbitrates left-edge pan gestures on iOS:
 * - When deeper inside a navigation stack (`navDepth > 1`), swipe-back takes priority.
 * - On the Coordinator root page (`navDepth === 1`) with the drawer closed, opens the drawer.
 */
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
