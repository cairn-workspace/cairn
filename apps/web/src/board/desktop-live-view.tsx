import type { ComputerRecord } from '@cairn/shared';
import { cn } from 'cn';
import { useEffect, useRef, useState } from 'react';
import { computerScreenWsUrl, openComputerScreen } from '../api/computer-screen.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { useI18n } from '../i18n/provider.js';

type Rfb = import('@novnc/novnc').default;

// What the stream itself says: opening the channel and the RFB handshake, frames arriving, or the stream gone.
export type DesktopLiveStatus = 'connecting' | 'live' | 'lost';

// A dropped stream comes back by itself, sooner for a blip than for a runner that stays away.
const RETRY_MS = [2_000, 5_000, 10_000, 30_000] as const;
const FIRST_FRAME_POLL_MS = 80;

export function canvasHasPaintedFrame(canvas: HTMLCanvasElement | null): boolean {
  if (canvas === null || canvas.width <= 0 || canvas.height <= 0) return false;
  if (canvas.dataset?.hasFrame === 'true') return true;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    return canvas.width !== 300 || canvas.height !== 150;
  }
  const w = canvas.width;
  const h = canvas.height;
  const samplePoints: readonly [number, number][] = [
    [Math.floor(w / 2), Math.floor(h / 2)],
    [0, 0],
    [w - 1, 0],
    [0, h - 1],
    [w - 1, h - 1],
    [Math.floor(w / 4), Math.floor(h / 4)],
    [Math.floor((w * 3) / 4), Math.floor((h * 3) / 4)],
  ];
  try {
    for (const [x, y] of samplePoints) {
      const pixel = ctx.getImageData(x, y, 1, 1).data;
      if ((pixel[3] ?? 0) > 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function frameOf(canvas: HTMLCanvasElement | null): string | null {
  if (canvas === null || canvas.width === 0 || canvas.height === 0) return null;
  try {
    return canvas.toDataURL('image/jpeg', 0.8);
  } catch {
    return null;
  }
}

/**
 * A runner's own desktop, live in the 电脑 tab: one persistent RFB stream (x11vnc on Linux, macOS Screen Sharing on
 * Mac), drawn by noVNC. Watching keeps `viewOnly = true`; 接管 flips `viewOnly = false` in place without reconnecting.
 * A stream that drops keeps its last frame, dimmed, and reconnects by itself; 重新连接 tries at once.
 */
export function DesktopLiveView({
  teamId,
  computer,
  leaseId,
  held,
  name,
  onStatus,
}: {
  teamId: string;
  computer: ComputerRecord;
  leaseId: string | null;
  held?: boolean;
  name: string;
  onStatus: (status: DesktopLiveStatus) => void;
}) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<Rfb | null>(null);
  const [status, setStatus] = useState<DesktopLiveStatus>('connecting');
  const [everLive, setEverLive] = useState(false);
  const [lastFrame, setLastFrame] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);
  const quietRetry = useRef(false);
  const reportStatus = useRef(onStatus);
  reportStatus.current = onStatus;
  const interactive = held ?? leaseId !== null;
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;

  useEffect(() => {
    reportStatus.current(status);
  }, [status]);

  useEffect(() => () => reportStatus.current('connecting'), []);

  useEffect(() => {
    const rfb = rfbRef.current;
    if (rfb === null) return;
    rfb.viewOnly = !interactive;
    rfb.focusOnClick = interactive;
    rfb.showDotCursor = interactive;
    if (interactive && status === 'live') {
      rfb.focus({ preventScroll: true });
    }
  }, [interactive, status]);

  useEffect(() => {
    const target = host.current;
    if (target === null) return;
    let cancelled = false;
    let rfb: Rfb | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let retry: number | undefined;
    let frameTimer: number | null = null;
    const clearFrameTimer = () => {
      if (frameTimer !== null) {
        window.clearInterval(frameTimer);
        frameTimer = null;
      }
    };
    if (!quietRetry.current) setStatus('connecting');
    quietRetry.current = false;
    const keepFrame = () => {
      const frame = frameOf(canvas);
      if (frame !== null) setLastFrame(frame);
    };
    const lose = () => {
      if (cancelled) return;
      setStatus('lost');
      const delay = RETRY_MS[Math.min(failures.current, RETRY_MS.length - 1)];
      failures.current += 1;
      retry = window.setTimeout(() => {
        quietRetry.current = true;
        setAttempt((n) => n + 1);
      }, delay);
    };
    const connect = async () => {
      try {
        const opened = await openComputerScreen(teamId, computer.id, { kind: 'view' });
        if (cancelled) return;
        const { default: RFB } = await import('@novnc/novnc');
        if (cancelled) return;
        const next = new RFB(target, computerScreenWsUrl(opened.path), {
          wsProtocols: opened.wsProtocols,
        });
        rfb = next;
        rfbRef.current = next;
        next.viewOnly = !interactiveRef.current;
        next.focusOnClick = interactiveRef.current;
        next.showDotCursor = interactiveRef.current;
        next.clipViewport = false;
        next.resizeSession = false;
        next.scaleViewport = true;
        next.background = 'transparent';
        const markLive = () => {
          if (cancelled) return;
          clearFrameTimer();
          setEverLive(true);
          setStatus('live');
          if (interactiveRef.current) next.focus({ preventScroll: true });
        };
        next.addEventListener('connect', () => {
          if (cancelled) return;
          failures.current = 0;
          canvas = target.querySelector('canvas');
          if (canvas === null || canvasHasPaintedFrame(canvas)) {
            markLive();
            return;
          }
          clearFrameTimer();
          frameTimer = window.setInterval(() => {
            if (cancelled) {
              clearFrameTimer();
              return;
            }
            canvas = target.querySelector('canvas');
            if (canvasHasPaintedFrame(canvas)) {
              markLive();
            }
          }, FIRST_FRAME_POLL_MS);
        });
        next.addEventListener('disconnect', () => {
          if (cancelled) return;
          clearFrameTimer();
          keepFrame();
          rfb = null;
          rfbRef.current = null;
          lose();
        });
      } catch {
        lose();
      }
    };
    void connect();
    return () => {
      cancelled = true;
      clearFrameTimer();
      window.clearTimeout(retry);
      keepFrame();
      rfbRef.current = null;
      rfb?.disconnect();
    };
  }, [teamId, computer.id, attempt]);

  const reconnect = () => {
    failures.current = 0;
    setAttempt((n) => n + 1);
  };

  return (
    <div
      data-testid="desktop-live"
      data-status={status}
      data-interactive={interactive ? 'true' : 'false'}
      className={cn(
        'absolute inset-0 overflow-hidden bg-(--screen-letterbox)',
        interactive && 'ring-2 ring-foreground ring-inset',
      )}
    >
      {lastFrame !== null && status !== 'live' && (
        <img
          alt=""
          aria-hidden="true"
          draggable={false}
          data-testid="desktop-live-last-frame"
          src={lastFrame}
          className="absolute inset-0 size-full object-contain opacity-35"
        />
      )}
      <div
        ref={host}
        role="img"
        aria-label={t('{name} 的屏幕', { name })}
        data-testid="desktop-live-screen"
        className={cn(
          'absolute inset-0 [&_canvas]:outline-none',
          status !== 'live' && 'invisible',
          interactive ? 'cursor-none touch-none' : 'pointer-events-none',
        )}
      />
      {status !== 'live' && (
        // The notice sits on the screen's dark letterbox in both themes, so its button takes the lightbox ink (C58).
        <div
          data-testid="desktop-live-notice"
          data-slot="lightbox-controls"
          className="absolute inset-0 grid place-items-center px-6 text-center text-ui text-(--lightbox-ink)"
        >
          {status === 'connecting' ? (
            <span className="flex items-center gap-2">
              <RingSpinner aria-hidden="true" className="size-4" />
              {t('正在连接')}
            </span>
          ) : (
            <span className="flex flex-col items-center gap-3">
              <span>{everLive ? t('连接已断开') : t('无法连接')}</span>
              <Button
                variant="secondary"
                size="sm"
                data-testid="desktop-live-reconnect"
                className="bg-(--lightbox-hover) px-3 pointer-coarse:h-11"
                onClick={reconnect}
              >
                {t('重新连接')}
              </Button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
