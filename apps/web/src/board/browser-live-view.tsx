import { AGENT_BROWSER_RUNNER_OUTDATED, type ComputerRecord } from '@cairn/shared';
import { cn } from 'cn';
import { Globe } from 'lucide-react';
import {
  type CompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { ApiError } from '../api/client.js';
import { computerScreenWsUrl, openComputerScreen } from '../api/computer-screen.js';
import { Textarea } from '../components/ui/textarea.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing, isImeKeyEvent } from '../lib/ime.js';

export const BROWSER_PAGE_WIDTH = 1280;
const RETRY_MS = 2_000;
const CLOSED_RETRY_MS = 10_000;
const DOUBLE_CLICK_MS = 400;

export type BrowserLiveStatus = 'connecting' | 'live' | 'closed' | 'outdated' | 'failed';

export interface BrowserViewport {
  width: number;
  height: number;
}

export interface BrowserTab {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export function createLineReader(): (chunk: Uint8Array | string) => string[] {
  const decoder = new TextDecoder();
  let pending = '';
  return (chunk) => {
    pending += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const parts = pending.split('\n');
    pending = parts.pop() ?? '';
    return parts.filter((line) => line !== '');
  };
}

export function pagePoint(
  client: { x: number; y: number },
  box: { left: number; top: number; width: number; height: number },
  viewport: BrowserViewport,
): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0 || viewport.width <= 0 || viewport.height <= 0) return null;
  const scale = Math.min(box.width / viewport.width, box.height / viewport.height);
  const drawnWidth = viewport.width * scale;
  const drawnHeight = viewport.height * scale;
  const left = box.left + (box.width - drawnWidth) / 2;
  const top = box.top + (box.height - drawnHeight) / 2;
  const x = (client.x - left) / scale;
  const y = (client.y - top) / scale;
  if (x < 0 || y < 0 || x > viewport.width || y > viewport.height) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

export function modifiersOf(event: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): number {
  return (
    (event.altKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.metaKey ? 4 : 0) |
    (event.shiftKey ? 8 : 0)
  );
}

const MOUSE_BUTTONS = ['left', 'middle', 'right'] as const;

export function mouseButtonOf(button: number): 'left' | 'middle' | 'right' | 'none' {
  return MOUSE_BUTTONS[button] ?? 'none';
}

export function keyLine(
  eventType: 'keyDown' | 'keyUp',
  event: {
    key: string;
    code: string;
    keyCode: number;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  },
): string {
  return JSON.stringify({
    type: 'input_keyboard',
    eventType,
    key: event.key,
    code: event.code,
    windowsVirtualKeyCode: event.keyCode,
    modifiers: modifiersOf(event),
  });
}

export function textLines(text: string): string[] {
  return [...text.replace(/\r\n?/g, '\n')].map((ch) =>
    JSON.stringify({
      type: 'input_keyboard',
      eventType: 'char',
      text: ch === '\n' ? '\r' : ch,
      key: ch === '\n' ? 'Enter' : ch,
    }),
  );
}

function typesText(event: { key: string; ctrlKey: boolean; metaKey: boolean }): boolean {
  if (event.ctrlKey || event.metaKey) return event.key === 'v';
  return event.key.length === 1;
}

interface FrameLine {
  type: 'frame';
  seq?: unknown;
  data?: unknown;
  metadata?: { deviceWidth?: unknown; deviceHeight?: unknown };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function urlOfLine(line: Record<string, unknown>): string | null {
  if (typeof line.url === 'string') return line.url;
  if (line.type === 'tabs' && Array.isArray(line.tabs)) {
    const active = (line.tabs as { active?: unknown; url?: unknown }[]).find(
      (tab) => tab.active === true,
    );
    return typeof active?.url === 'string' ? active.url : null;
  }
  return null;
}

function jpegBlob(base64: string): Blob {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

const activeStreams = new Map<string, WebSocket>();
const streamGenerations = new Map<string, number>();

function closeSocket(ws: WebSocket): void {
  try {
    ws.close();
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export function registerBrowserStream(computerId: string, ws: WebSocket): void {
  const prev = activeStreams.get(computerId);
  if (prev !== undefined && prev !== ws) closeSocket(prev);
  activeStreams.set(computerId, ws);
}

export function releaseBrowserStream(computerId?: string): void {
  if (computerId === undefined) {
    for (const [id, ws] of activeStreams.entries()) {
      streamGenerations.set(id, (streamGenerations.get(id) ?? 0) + 1);
      activeStreams.delete(id);
      closeSocket(ws);
    }
    return;
  }
  streamGenerations.set(computerId, (streamGenerations.get(computerId) ?? 0) + 1);
  const ws = activeStreams.get(computerId);
  if (ws === undefined) return;
  activeStreams.delete(computerId);
  closeSocket(ws);
}

export function BrowserLiveView({
  teamId,
  computer,
  leaseId,
  onStatus,
  onUrl,
  onTabs,
  onInput,
}: {
  teamId: string;
  computer: ComputerRecord;
  leaseId: string | null;
  onStatus?: (status: BrowserLiveStatus) => void;
  onUrl?: (url: string) => void;
  onTabs?: (tabs: BrowserTab[]) => void;
  onInput?: () => void;
}) {
  const { t } = useI18n();
  const canvas = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const viewport = useRef<BrowserViewport>({ width: BROWSER_PAGE_WIDTH, height: 720 });
  const composing = useRef(false);
  const lastPress = useRef({ at: 0, x: 0, y: 0, count: 0 });
  const [status, setStatus] = useState<BrowserLiveStatus>('connecting');
  const [drawn, setDrawn] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const callbacks = useRef({ onStatus, onUrl, onTabs, onInput });
  callbacks.current = { onStatus, onUrl, onTabs, onInput };
  const online = computer.machine.online && computer.state !== 'failed';
  const interactive = leaseId !== null;

  useEffect(() => {
    callbacks.current.onStatus?.(status);
  }, [status]);

  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retry: number | undefined;
    let settleTimer: number | undefined;
    let closedLine = false;
    const generationAtStart = streamGenerations.get(computer.id) ?? 0;
    const again = (delay: number) => {
      if (cancelled) return;
      retry = window.setTimeout(() => setAttempt((n) => n + 1), delay);
    };
    const scheduleSettle = () => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        if (!cancelled && ws?.readyState === WebSocket.OPEN) {
          ws.send(new TextEncoder().encode(`${JSON.stringify({ type: 'config', quality: 88 })}\n`));
        }
      }, 400);
    };
    const draw = async (line: FrameLine) => {
      if (typeof line.data !== 'string') return;
      scheduleSettle();
      viewport.current = {
        width: numberOr(line.metadata?.deviceWidth, BROWSER_PAGE_WIDTH),
        height: numberOr(line.metadata?.deviceHeight, 720),
      };
      const bitmap = await createImageBitmap(jpegBlob(line.data)).catch(() => null);
      if (ws?.readyState === WebSocket.OPEN)
        ws.send(new TextEncoder().encode(`${JSON.stringify({ type: 'ack', seq: line.seq })}\n`));
      const target = canvas.current;
      if (bitmap === null || cancelled || target === null) return;
      if (target.width !== bitmap.width) target.width = bitmap.width;
      if (target.height !== bitmap.height) target.height = bitmap.height;
      target.getContext('2d')?.drawImage(bitmap, 0, 0);
      bitmap.close();
      setDrawn(true);
    };
    setStatus('connecting');
    const connect = async () => {
      try {
        const opened = await openComputerScreen(
          teamId,
          computer.id,
          leaseId !== null ? { kind: 'control', leaseId } : { kind: 'view' },
        );
        if (cancelled || (streamGenerations.get(computer.id) ?? 0) !== generationAtStart) return;
        ws = new WebSocket(computerScreenWsUrl(opened.path), opened.wsProtocols);
        ws.binaryType = 'arraybuffer';
        socket.current = ws;
        registerBrowserStream(computer.id, ws);
        const read = createLineReader();
        ws.addEventListener('message', (event) => {
          const chunk =
            typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer);
          for (const raw of read(chunk)) {
            let line: Record<string, unknown>;
            try {
              line = JSON.parse(raw) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (line.type === 'cairn' && line.state === 'closed') {
              closedLine = true;
              setStatus('closed');
              continue;
            }
            if (line.type === 'frame') {
              setStatus('live');
              void draw(line as unknown as FrameLine);
              continue;
            }
            if (line.type === 'status') {
              viewport.current = {
                width: numberOr(line.viewportWidth, viewport.current.width),
                height: numberOr(line.viewportHeight, viewport.current.height),
              };
            }
            if (line.type === 'tabs' && Array.isArray(line.tabs)) {
              const parsedTabs: BrowserTab[] = [];
              for (const [idx, item] of line.tabs.entries()) {
                if (typeof item !== 'object' || item === null) continue;
                const rec = item as Record<string, unknown>;
                const id =
                  typeof rec.tabId === 'string'
                    ? rec.tabId
                    : typeof rec.id === 'string'
                      ? rec.id
                      : typeof rec.targetId === 'string'
                        ? rec.targetId
                        : `t${idx + 1}`;
                const tabUrl = typeof rec.url === 'string' ? rec.url : 'about:blank';
                const tabTitle =
                  typeof rec.title === 'string' && rec.title.trim() !== '' ? rec.title : tabUrl;
                parsedTabs.push({
                  id,
                  title: tabTitle,
                  url: tabUrl,
                  active: rec.active === true,
                });
              }
              callbacks.current.onTabs?.(parsedTabs);
            }
            const url = urlOfLine(line);
            if (url !== null) callbacks.current.onUrl?.(url);
          }
        });
        ws.addEventListener('close', () => {
          if (activeStreams.get(computer.id) === ws) activeStreams.delete(computer.id);
          if (cancelled) return;
          socket.current = null;
          again(closedLine ? CLOSED_RETRY_MS : RETRY_MS);
        });
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.message === AGENT_BROWSER_RUNNER_OUTDATED) {
          setStatus('outdated');
          return;
        }
        setStatus('failed');
        again(RETRY_MS);
      }
    };
    void connect();
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
      window.clearTimeout(settleTimer);
      socket.current = null;
      if (ws !== null && activeStreams.get(computer.id) === ws) {
        activeStreams.delete(computer.id);
      }
      ws?.close();
    };
  }, [teamId, computer.id, leaseId, online, attempt]);

  useEffect(() => {
    if (interactive) keys.current?.focus({ preventScroll: true });
  }, [interactive]);

  useEffect(() => {
    const target = canvas.current;
    if (target === null || !interactive) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = pagePoint(
        { x: event.clientX, y: event.clientY },
        target.getBoundingClientRect(),
        viewport.current,
      );
      if (point === null) return;
      send(
        JSON.stringify({
          type: 'input_mouse',
          eventType: 'mouseWheel',
          ...point,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers: modifiersOf(event),
        }),
      );
    };
    target.addEventListener('wheel', onWheel, { passive: false });
    return () => target.removeEventListener('wheel', onWheel);
  }, [interactive]);

  const send = (...lines: string[]) => {
    const ws = socket.current;
    if (ws === null || ws.readyState !== WebSocket.OPEN || leaseId === null) return;
    ws.send(new TextEncoder().encode(lines.map((line) => `${line}\n`).join('')));
    callbacks.current.onInput?.();
  };

  const mouse = (
    event: ReactPointerEvent<HTMLCanvasElement>,
    eventType: 'mousePressed' | 'mouseReleased' | 'mouseMoved',
    clickCount = 0,
  ) => {
    const point = pagePoint(
      { x: event.clientX, y: event.clientY },
      event.currentTarget.getBoundingClientRect(),
      viewport.current,
    );
    if (point === null) return;
    send(
      JSON.stringify({
        type: 'input_mouse',
        eventType,
        ...point,
        button:
          eventType === 'mouseMoved' && event.buttons === 0
            ? 'none'
            : mouseButtonOf(event.button === -1 ? 0 : event.button),
        clickCount,
        modifiers: modifiersOf(event),
      }),
    );
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    event.preventDefault();
    keys.current?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const previous = lastPress.current;
    const near =
      event.timeStamp - previous.at < DOUBLE_CLICK_MS &&
      Math.abs(event.clientX - previous.x) < 4 &&
      Math.abs(event.clientY - previous.y) < 4;
    const count = near ? previous.count + 1 : 1;
    lastPress.current = { at: event.timeStamp, x: event.clientX, y: event.clientY, count };
    mouse(event, 'mousePressed', count);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!interactive || composing.current || isImeComposing(event)) return;
    send(keyLine('keyDown', event));
    if (!typesText(event)) event.preventDefault();
  };

  const onKeyUp = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!interactive || composing.current || isImeKeyEvent(event)) return;
    send(keyLine('keyUp', event));
  };

  const flushText = (field: HTMLTextAreaElement) => {
    const text = field.value;
    field.value = '';
    if (text !== '') send(...textLines(text));
  };

  const offline = !online;
  const notice = offline
    ? t('电脑离线')
    : status === 'closed'
      ? t('浏览器已关闭')
      : status === 'outdated'
        ? t('这台电脑需要更新 Cairn 才能显示浏览器')
        : status === 'failed'
          ? t('暂时无法连接浏览器')
          : status === 'connecting' && !drawn
            ? t('正在连接浏览器')
            : null;

  return (
    <div
      data-testid="browser-live"
      data-status={offline ? 'offline' : status}
      data-interactive={interactive ? 'true' : 'false'}
      className={cn(
        'relative flex min-h-0 flex-1 items-center justify-center overflow-hidden',
        drawn ? 'bg-(--screen-letterbox)' : 'bg-group',
        interactive && 'ring-2 ring-foreground ring-inset',
      )}
    >
      <canvas
        ref={canvas}
        data-testid="browser-live-canvas"
        aria-label={t('Coordinator 的浏览器')}
        className={cn(
          'max-h-full max-w-full object-contain',
          !drawn && 'invisible',
          (offline || status === 'closed') && 'opacity-35',
          interactive ? 'cursor-default touch-none' : 'pointer-events-none',
        )}
        onPointerDown={onPointerDown}
        onPointerMove={(event) => interactive && mouse(event, 'mouseMoved')}
        onPointerUp={(event) =>
          interactive && mouse(event, 'mouseReleased', lastPress.current.count)
        }
        onContextMenu={(event) => interactive && event.preventDefault()}
      />
      {interactive && (
        <Textarea
          ref={keys}
          aria-label={t('在网页里输入')}
          data-testid="browser-live-keys"
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          className="absolute top-0 left-0 size-px min-h-0 resize-none overflow-hidden border-0 p-0 opacity-0"
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event: CompositionEvent<HTMLTextAreaElement>) => {
            composing.current = false;
            flushText(event.currentTarget);
          }}
          onInput={(event) => {
            if (!composing.current) flushText(event.currentTarget);
          }}
        />
      )}
      {notice !== null && (
        <div
          data-testid="browser-live-notice"
          className={cn(
            'absolute inset-0 grid place-items-center px-6 text-center text-ui',
            drawn ? 'text-(--lightbox-ink)' : 'text-content-secondary',
          )}
        >
          <span className="flex max-w-96 flex-col items-center gap-3">
            <Globe aria-hidden="true" className="size-5.5 opacity-60" strokeWidth={1.75} />
            <span>{notice}</span>
          </span>
        </div>
      )}
    </div>
  );
}
