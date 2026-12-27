const NEAR_END_PX = 48;

export function endInView(scroll: { offset: number; viewport: number; content: number }): boolean | null {
  if (scroll.viewport === 0) return null;
  return scroll.offset + scroll.viewport >= scroll.content - NEAR_END_PX;
}

export const keepsHold = (held: boolean, scroll: { atEnd: boolean; moved: number }): boolean => held && !(scroll.atEnd && scroll.moved > 1);

interface Place {
  y: number;
  height: number;
}

export function staysPinned(pinned: boolean, atEnd: boolean, before: Place, now: Place): boolean {
  if (atEnd) return true;
  const readerMovedUp = now.y < before.y - 1 && now.height === before.height;
  return pinned && !readerMovedUp;
}

const PAGE_FOOT = 20;
export const footUnderDock = (dock: number): number => Math.max(0, dock - 12);
export const endOffset = (page: { top: number; dock: number; viewport: number }): number =>
  Math.max(0, page.top + footUnderDock(page.dock) + PAGE_FOOT - page.viewport);

export function shouldFollowLayout(state: {
  pinned: boolean;
  held: boolean;
  settling: boolean;
  running: boolean;
  composerResized: boolean;
  widthResized: boolean;
  mediaResized?: boolean;
  moved: number;
}): boolean {
  if (!state.pinned || state.held) return false;
  return state.settling || state.running || state.composerResized || state.widthResized || Boolean(state.mediaResized);
}

const mediaLoadHandlers = new Set<() => void>();

export function registerTranscriptMediaLoad(handler: () => void): () => void {
  mediaLoadHandlers.add(handler);
  return () => {
    mediaLoadHandlers.delete(handler);
  };
}

export function notifyTranscriptMediaLoaded(): void {
  for (const handler of mediaLoadHandlers) handler();
}

export function createEndFollower(
  scrollToEnd: () => void,
  canFollow: () => boolean,
  delayMs = 16,
): { schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule() {
      scrollToEnd();
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (canFollow()) scrollToEnd();
      }, delayMs);
    },
    cancel() {
      clearTimeout(timer);
    },
  };
}
