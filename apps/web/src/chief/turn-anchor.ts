export const TURN_ANCHOR_SPACER_SLOT = 'turn-anchor-spacer';
export const TURN_ANCHOR_KEY_ATTR = 'data-turn-anchor-key';
export const TURN_ANCHOR_GLIDE_MS = 280;
export const TURN_ANCHOR_SMOOTH_MAX_RATIO = 1.5;

export interface SafeTopInsetInput {
  streamPaddingTop: number;
  fadeTop: number;
  fadeInsetTop: number;
  viewportHeight: number;
}

export interface TurnAnchorLayoutInput {
  viewportHeight: number;
  naturalContentHeight: number;
  realContentHeight: number;
  anchorTopInScroll: number;
  anchorHeight: number;
  topInset: number;
}

export interface TurnAnchorLayout {
  overflows: boolean;
  targetScrollTop: number;
  spacerHeight: number;
  needsScroll: boolean;
}

export interface TurnAnchorMetrics extends TurnAnchorLayoutInput {
  spacerHeight: number;
}

export function easeOutExpo(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return 1 - 2 ** (-10 * t);
}

export function computeSafeTopInset(input: SafeTopInsetInput): number {
  const { streamPaddingTop, fadeTop, fadeInsetTop, viewportHeight } = input;
  const raw = Math.max(streamPaddingTop, fadeTop, fadeInsetTop > 0 ? fadeInsetTop + 28 : 0, 24);
  if (viewportHeight <= 0) return Math.round(raw);
  const maxAllowed = Math.max(12, Math.floor(viewportHeight * 0.35));
  return Math.round(Math.min(raw, maxAllowed));
}

export function shortTurnStillHasRoom(
  input: Pick<
    TurnAnchorLayoutInput,
    'viewportHeight' | 'anchorTopInScroll' | 'anchorHeight' | 'topInset'
  >,
): boolean {
  if (input.viewportHeight <= 0) return false;
  const availableBelowTop = Math.max(0, input.viewportHeight - input.topInset);
  const minReplyRoom = Math.min(140, Math.floor(availableBelowTop * 0.3));
  return input.anchorTopInScroll + input.anchorHeight <= input.viewportHeight - minReplyRoom;
}

export function computeTurnAnchorLayout(input: TurnAnchorLayoutInput): TurnAnchorLayout {
  const {
    viewportHeight,
    naturalContentHeight,
    realContentHeight,
    anchorTopInScroll,
    anchorHeight,
    topInset,
  } = input;
  const availableBelowTop = Math.max(0, viewportHeight - topInset);
  const minReplyRoom = Math.min(140, Math.floor(availableBelowTop * 0.3));
  const needsRoom = anchorTopInScroll + anchorHeight > viewportHeight - minReplyRoom;
  if (viewportHeight <= 0 || (naturalContentHeight <= viewportHeight + 1 && !needsRoom)) {
    return {
      overflows: false,
      targetScrollTop: 0,
      spacerHeight: 0,
      needsScroll: false,
    };
  }
  const topAligned = anchorTopInScroll - topInset;
  const bottomRoomAligned = anchorTopInScroll + anchorHeight - (viewportHeight - minReplyRoom);
  const targetScrollTop = Math.max(0, Math.round(Math.max(topAligned, bottomRoomAligned)));
  const spacerHeight = Math.min(
    viewportHeight,
    Math.max(0, Math.ceil(targetScrollTop + viewportHeight - realContentHeight)),
  );
  return {
    overflows: true,
    targetScrollTop,
    spacerHeight,
    needsScroll: true,
  };
}

export function computeClampedSpacerHeight(input: {
  currentSpacerHeight: number;
  scrollTop: number;
  viewportHeight: number;
  realContentHeight: number;
}): number {
  const maxAllowed = Math.max(
    0,
    Math.ceil(input.scrollTop + input.viewportHeight - input.realContentHeight),
  );
  return Math.max(0, Math.min(input.currentSpacerHeight, maxAllowed));
}

function parsePx(value: string): number {
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function measureTurnAnchorMetrics(
  viewport: HTMLElement,
  stream: HTMLElement,
  spacer: HTMLElement | null,
  anchorItem: HTMLElement,
): TurnAnchorMetrics {
  const vpRect = viewport.getBoundingClientRect();
  const viewportHeight = viewport.clientHeight || Math.round(vpRect.height);
  const spacerHeight = spacer?.offsetHeight ?? 0;

  let minTop = Number.POSITIVE_INFINITY;
  let maxBottom = Number.NEGATIVE_INFINITY;
  for (const child of stream.children) {
    if (!(child instanceof HTMLElement)) continue;
    if (
      child === spacer ||
      child.dataset.slot === TURN_ANCHOR_SPACER_SLOT ||
      child.hasAttribute('data-message-scroller-spacer')
    ) {
      continue;
    }
    const r = child.getBoundingClientRect();
    if (r.height === 0 && child.childElementCount === 0) continue;
    if (r.top < minTop) minTop = r.top;
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }

  const streamStyle = getComputedStyle(stream);
  const vpStyle = getComputedStyle(viewport);
  const streamPaddingTop = parsePx(streamStyle.paddingTop);
  const streamPaddingBottom = parsePx(streamStyle.paddingBottom);
  const vpPaddingBottom = parsePx(vpStyle.paddingBottom);
  const childrenSpan =
    Number.isFinite(minTop) && Number.isFinite(maxBottom) ? Math.max(0, maxBottom - minTop) : 0;
  const naturalContentHeight = Math.ceil(
    streamPaddingTop + childrenSpan + streamPaddingBottom + vpPaddingBottom,
  );
  const realContentHeight =
    naturalContentHeight > viewportHeight + 1
      ? Math.max(naturalContentHeight, Math.max(0, viewport.scrollHeight - spacerHeight))
      : naturalContentHeight;

  const itemRect = anchorItem.getBoundingClientRect();
  const msgEl = anchorItem.querySelector<HTMLElement>('[data-testid="chief-msg"]');
  let innerOffset = parsePx(getComputedStyle(anchorItem).paddingTop);
  let anchorHeight = itemRect.height;
  if (msgEl !== null) {
    const msgOffsetHeight = msgEl.offsetHeight;
    if (msgEl.offsetParent === anchorItem) {
      innerOffset = Math.max(innerOffset, msgEl.offsetTop);
    } else if (msgEl.offsetParent === anchorItem.offsetParent) {
      innerOffset = Math.max(innerOffset, msgEl.offsetTop - anchorItem.offsetTop);
    } else {
      const marginTop = parsePx(getComputedStyle(msgEl).marginTop);
      if (anchorItem.offsetHeight >= msgOffsetHeight + marginTop - 1) {
        innerOffset = Math.max(innerOffset, marginTop);
      }
    }
    if (msgOffsetHeight > 0) {
      anchorHeight = msgOffsetHeight;
    }
  }
  const anchorTopInScroll = itemRect.top - vpRect.top + viewport.scrollTop + innerOffset;

  const fadeSize = parsePx(vpStyle.getPropertyValue('--scroll-fade-size'));
  const fadeTopRaw = parsePx(vpStyle.getPropertyValue('--scroll-fade-size-top'));
  const fadeTop = fadeTopRaw > 0 ? fadeTopRaw : fadeSize;
  const fadeInsetTop = parsePx(vpStyle.getPropertyValue('--scroll-fade-inset-top'));
  const topInset = computeSafeTopInset({
    streamPaddingTop,
    fadeTop,
    fadeInsetTop,
    viewportHeight,
  });

  return {
    viewportHeight,
    naturalContentHeight,
    realContentHeight,
    anchorTopInScroll,
    anchorHeight: Math.max(0, anchorHeight),
    topInset,
    spacerHeight,
  };
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
