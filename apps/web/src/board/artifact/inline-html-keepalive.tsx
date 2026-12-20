import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  EMPTY_KEEP_ALIVE_POOL,
  type KeepAliveArtifactPool,
  MAX_KEEP_ALIVE_ARTIFACTS,
  upsertKeepAliveArtifact,
} from './artifact-keepalive.js';
import { useSyncPreviewIframeTheme } from './preview-theme-sync.js';
import { FRAME_SANDBOX, handlePreviewOpenLinkMessage } from './srcdoc.js';

interface InlineHtmlSlotRegistration {
  readonly key: string;
  readonly title: string;
  readonly srcdoc: string;
  readonly slotEl: HTMLElement;
  readonly scrollContainerEl: HTMLElement | null;
  readonly controlsEl: HTMLElement | null;
  readonly frameAriaTitle: string;
}

export interface RectLike {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface InlineKeepAliveGeometry {
  readonly visible: boolean;
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
  readonly clipTop: number;
  readonly clipRight: number;
  readonly clipBottom: number;
  readonly clipLeft: number;
}

const HIDDEN_GEOMETRY: InlineKeepAliveGeometry = {
  visible: false,
  top: -9999,
  left: -9999,
  width: 0,
  height: 0,
  clipTop: 0,
  clipRight: 0,
  clipBottom: 0,
  clipLeft: 0,
};

export function computeInlineKeepAliveRect(
  slotRect: RectLike,
  clipRect: RectLike | null,
  hostRect: RectLike,
): InlineKeepAliveGeometry {
  const width = slotRect.width;
  const height = slotRect.height;
  if (width <= 0 || height <= 0 || hostRect.width <= 0 || hostRect.height <= 0) {
    return HIDDEN_GEOMETRY;
  }

  const clip = clipRect ?? hostRect;
  const clipTop = Math.max(0, clip.top - slotRect.top);
  const clipRight = Math.max(0, slotRect.right - clip.right);
  const clipBottom = Math.max(0, slotRect.bottom - clip.bottom);
  const clipLeft = Math.max(0, clip.left - slotRect.left);

  if (clipTop + clipBottom >= height - 1 || clipLeft + clipRight >= width - 1) {
    return HIDDEN_GEOMETRY;
  }

  return {
    visible: true,
    top: slotRect.top - hostRect.top,
    left: slotRect.left - hostRect.left,
    width,
    height,
    clipTop,
    clipRight,
    clipBottom,
    clipLeft,
  };
}

export function buildInlineKeepAliveClipPath(
  geom: InlineKeepAliveGeometry,
  controlsRel: RectLike | null,
): string {
  const x0 = geom.clipLeft;
  const y0 = geom.clipTop;
  const x1 = Math.max(x0, geom.width - geom.clipRight);
  const y1 = Math.max(y0, geom.height - geom.clipBottom);

  if (controlsRel !== null && controlsRel.width > 0 && controlsRel.height > 0) {
    const margin = 2;
    const cx0 = Math.max(x0, controlsRel.left - margin);
    const cy0 = Math.max(y0, controlsRel.top - margin);
    const cx1 = Math.min(x1, controlsRel.right + margin);
    const cy1 = Math.min(y1, controlsRel.bottom + margin);
    if (cx1 > cx0 && cy1 > cy0) {
      return `polygon(evenodd, ${x0}px ${y0}px, ${x1}px ${y0}px, ${x1}px ${y1}px, ${x0}px ${y1}px, ${x0}px ${y0}px, ${cx0}px ${cy0}px, ${cx0}px ${cy1}px, ${cx1}px ${cy1}px, ${cx1}px ${cy0}px, ${cx0}px ${cy0}px)`;
    }
  }

  return `inset(${geom.clipTop}px ${geom.clipRight}px ${geom.clipBottom}px ${geom.clipLeft}px)`;
}

function isSlotInHiddenSubtree(slotEl: HTMLElement): boolean {
  if (!slotEl.isConnected) return true;
  if (slotEl.closest('[inert], [aria-hidden="true"], [hidden]') !== null) return true;
  return false;
}

interface AttachedSlotState {
  readonly key: string;
  readonly slotEl: HTMLElement;
  readonly scrollContainerEl: HTMLElement | null;
  readonly controlsEl: HTMLElement | null;
  readonly frameAriaTitle: string;
}

interface KeepAliveDocRecord {
  readonly key: string;
  readonly title: string;
  readonly srcdoc: string;
}

interface StoreSnapshot {
  readonly pool: KeepAliveArtifactPool;
  readonly docsByKey: Readonly<Record<string, KeepAliveDocRecord>>;
  readonly attached: AttachedSlotState | null;
  readonly syncTick: number;
}

interface InlineHtmlKeepAliveStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => StoreSnapshot;
  registerSlot: (reg: InlineHtmlSlotRegistration) => void;
  detachSlot: (key: string, slotEl: HTMLElement) => void;
}

function createInlineHtmlKeepAliveStore(): InlineHtmlKeepAliveStore {
  const listeners = new Set<() => void>();
  let snapshot: StoreSnapshot = {
    pool: EMPTY_KEEP_ALIVE_POOL,
    docsByKey: {},
    attached: null,
    syncTick: 0,
  };

  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return snapshot;
    },
    registerSlot(reg) {
      const nextPool = upsertKeepAliveArtifact(
        snapshot.pool,
        { key: reg.key, name: reg.title },
        MAX_KEEP_ALIVE_ARTIFACTS,
      );
      const existingDoc = snapshot.docsByKey[reg.key];
      const docChanged =
        existingDoc === undefined ||
        existingDoc.srcdoc !== reg.srcdoc ||
        existingDoc.title !== reg.title;
      const nextDocs = docChanged
        ? {
            ...snapshot.docsByKey,
            [reg.key]: { key: reg.key, title: reg.title, srcdoc: reg.srcdoc },
          }
        : snapshot.docsByKey;

      const cur = snapshot.attached;
      if (
        !docChanged &&
        nextPool === snapshot.pool &&
        cur !== null &&
        cur.key === reg.key &&
        cur.slotEl === reg.slotEl &&
        cur.scrollContainerEl === reg.scrollContainerEl &&
        cur.controlsEl === reg.controlsEl &&
        cur.frameAriaTitle === reg.frameAriaTitle
      ) {
        return;
      }

      snapshot = {
        pool: nextPool,
        docsByKey: nextDocs,
        attached: {
          key: reg.key,
          slotEl: reg.slotEl,
          scrollContainerEl: reg.scrollContainerEl,
          controlsEl: reg.controlsEl,
          frameAriaTitle: reg.frameAriaTitle,
        },
        syncTick: snapshot.syncTick + 1,
      };
      emit();
    },
    detachSlot(key, slotEl) {
      const cur = snapshot.attached;
      if (cur === null || cur.key !== key || cur.slotEl !== slotEl) return;
      snapshot = {
        ...snapshot,
        attached: null,
        syncTick: snapshot.syncTick + 1,
      };
      emit();
    },
  };
}

interface InlineHtmlKeepAliveHandle {
  readonly store: InlineHtmlKeepAliveStore;
  registerSlot: (reg: InlineHtmlSlotRegistration) => void;
  detachSlot: (key: string, slotEl: HTMLElement) => void;
}

const InlineHtmlKeepAliveContext = createContext<InlineHtmlKeepAliveHandle | null>(null);

export function useInlineHtmlKeepAlive(): InlineHtmlKeepAliveHandle | null {
  return useContext(InlineHtmlKeepAliveContext);
}

export function findInlineScrollContainer(slotEl: HTMLElement | null): HTMLElement | null {
  if (slotEl === null) return null;
  return slotEl.closest<HTMLElement>(
    '[data-testid="chief-body"], [data-slot="message-scroller"], [data-testid="side-panel-scroll"]',
  );
}

export function InlineHtmlKeepAliveProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<InlineHtmlKeepAliveStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createInlineHtmlKeepAliveStore();
  }
  const store = storeRef.current;

  const value = useMemo<InlineHtmlKeepAliveHandle>(
    () => ({
      store,
      registerSlot: (reg) => store.registerSlot(reg),
      detachSlot: (key, slotEl) => store.detachSlot(key, slotEl),
    }),
    [store],
  );

  return (
    <InlineHtmlKeepAliveContext.Provider value={value}>
      {children}
    </InlineHtmlKeepAliveContext.Provider>
  );
}

function KeptInlineHtmlFrame({
  itemKey,
  doc,
  attachedMeta,
  hostElRef,
  syncTick,
}: {
  itemKey: string;
  doc: KeepAliveDocRecord;
  attachedMeta: AttachedSlotState | null;
  hostElRef: React.RefObject<HTMLDivElement | null>;
  syncTick: number;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const active = attachedMeta !== null;

  useSyncPreviewIframeTheme(frameRef);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      handlePreviewOpenLinkMessage(event, frameRef.current?.contentWindow);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const applyPosition = useCallback(() => {
    const wrapEl = wrapRef.current;
    if (wrapEl === null) return;
    const hostEl = hostElRef.current;
    if (!active || hostEl === null || isSlotInHiddenSubtree(attachedMeta.slotEl)) {
      wrapEl.style.visibility = 'hidden';
      wrapEl.style.pointerEvents = 'none';
      wrapEl.style.transform = 'translate3d(-9999px, -9999px, 0)';
      wrapEl.style.clipPath = '';
      return;
    }

    const slotRect = attachedMeta.slotEl.getBoundingClientRect();
    const hostRect = hostEl.getBoundingClientRect();
    const clipRect = attachedMeta.scrollContainerEl?.getBoundingClientRect() ?? null;
    const geom = computeInlineKeepAliveRect(slotRect, clipRect, hostRect);

    if (!geom.visible) {
      wrapEl.style.visibility = 'hidden';
      wrapEl.style.pointerEvents = 'none';
      wrapEl.style.transform = 'translate3d(-9999px, -9999px, 0)';
      wrapEl.style.clipPath = '';
      return;
    }

    let controlsRel: RectLike | null = null;
    if (attachedMeta.controlsEl?.isConnected) {
      const cr = attachedMeta.controlsEl.getBoundingClientRect();
      controlsRel = {
        top: cr.top - slotRect.top,
        left: cr.left - slotRect.left,
        right: cr.right - slotRect.left,
        bottom: cr.bottom - slotRect.top,
        width: cr.width,
        height: cr.height,
      };
    }

    wrapEl.style.width = `${geom.width}px`;
    wrapEl.style.height = `${geom.height}px`;
    wrapEl.style.transform = `translate3d(${geom.left}px, ${geom.top}px, 0)`;
    wrapEl.style.clipPath = buildInlineKeepAliveClipPath(geom, controlsRel);
    wrapEl.style.visibility = 'visible';
    wrapEl.style.pointerEvents = 'auto';
  }, [active, attachedMeta, hostElRef]);

  useLayoutEffect(() => {
    void syncTick;
    applyPosition();
  }, [applyPosition, syncTick]);

  useEffect(() => {
    if (!active) return;
    let rafId = 0;
    const schedule = () => {
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        applyPosition();
      });
    };
    const scrollTarget = attachedMeta.scrollContainerEl;
    scrollTarget?.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedule()) : null;
    ro?.observe(attachedMeta.slotEl);
    if (attachedMeta.controlsEl !== null) ro?.observe(attachedMeta.controlsEl);
    if (scrollTarget !== null) ro?.observe(scrollTarget);
    if (hostElRef.current !== null) ro?.observe(hostElRef.current);

    const homeSection = attachedMeta.slotEl.closest('[data-testid="home-c"]');
    const mo =
      homeSection !== null && typeof MutationObserver === 'function'
        ? new MutationObserver(() => applyPosition())
        : null;
    if (homeSection !== null && mo !== null) {
      mo.observe(homeSection, {
        attributes: true,
        attributeFilter: ['inert', 'aria-hidden', 'hidden', 'class'],
      });
    }

    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      scrollTarget?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [active, applyPosition, attachedMeta, hostElRef]);

  return (
    <div
      ref={wrapRef}
      data-inline-keepalive-key={itemKey}
      data-inline-keepalive-active={active ? 'true' : 'false'}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        visibility: 'hidden',
        pointerEvents: 'none',
        transform: 'translate3d(-9999px, -9999px, 0)',
      }}
      className="overflow-hidden rounded-b-(--radius-card) bg-canvas"
    >
      <iframe
        ref={frameRef}
        title={attachedMeta?.frameAriaTitle ?? doc.title}
        sandbox={FRAME_SANDBOX}
        srcDoc={doc.srcdoc}
        data-testid={active ? 'chat-artifact-html-frame' : undefined}
        className="block h-full w-full border-0 bg-canvas"
      />
    </div>
  );
}

export function InlineHtmlKeepAliveHost() {
  const ctx = useInlineHtmlKeepAlive();
  const hostElRef = useRef<HTMLDivElement | null>(null);
  const snapshot = useSyncExternalStore(
    ctx?.store.subscribe ?? NOOP_SUBSCRIBE,
    ctx?.store.getSnapshot ?? EMPTY_SNAPSHOT_GETTER,
    EMPTY_SNAPSHOT_GETTER,
  );
  if (ctx === null || snapshot.pool.items.length === 0) return null;

  return (
    <div
      ref={hostElRef}
      data-testid="inline-html-keepalive-host"
      className="pointer-events-none absolute inset-0 z-[5] overflow-hidden"
    >
      {snapshot.pool.items.map((item) => {
        const doc = snapshot.docsByKey[item.key];
        if (doc === undefined) return null;
        const attachedMeta =
          snapshot.attached !== null && snapshot.attached.key === item.key
            ? snapshot.attached
            : null;
        return (
          <KeptInlineHtmlFrame
            key={item.key}
            itemKey={item.key}
            doc={doc}
            attachedMeta={attachedMeta}
            hostElRef={hostElRef}
            syncTick={snapshot.syncTick}
          />
        );
      })}
    </div>
  );
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_SNAPSHOT: StoreSnapshot = {
  pool: EMPTY_KEEP_ALIVE_POOL,
  docsByKey: {},
  attached: null,
  syncTick: 0,
};
const EMPTY_SNAPSHOT_GETTER = () => EMPTY_SNAPSHOT;
