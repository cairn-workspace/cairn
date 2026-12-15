import type { ComputerRecord, MachineOsPlatform } from '@cairn/shared';
import { cn } from 'cn';
import { Lock } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  computerScreenWsUrl,
  lanDirectCandidateTargets,
  openComputerScreen,
  setComputerClipboard,
} from '../api/computer-screen.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { useI18n } from '../i18n/provider.js';
import { readClipboard, writeClipboard } from '../lib/clipboard.js';
import {
  hasNonLatin1Chars,
  isMacViewerPlatform,
  isMetaModifierKey,
  normalizeRemoteClipboardText,
  releaseRemoteModifiers,
  resolveMacTargetShortcut,
  resolveMetaModifierKeysym,
  resolveRemoteShortcut,
  sendRemoteKeyCombo,
} from './desktop-keymap.js';
import { getDesktopFrameSnapshot, saveDesktopFrameSnapshot } from './desktop-live-cache.js';

type Rfb = import('@novnc/novnc').default;

// What the stream itself says: opening the channel and the RFB handshake, frames arriving, or the stream gone.
export type DesktopLiveStatus = 'connecting' | 'live' | 'lost';

// A dropped stream comes back by itself, sooner for a blip than for a runner that stays away.
const RETRY_MS = [2_000, 5_000, 10_000, 30_000] as const;
const FIRST_FRAME_POLL_MS = 80;
const LAN_DIRECT_CONNECT_TIMEOUT_MS = 2_500;
const ACTIVE_QUALITY_LEVEL = 6;
const ACTIVE_COMPRESSION_LEVEL = 2;
const BACKGROUND_QUALITY_LEVEL = 1;
const BACKGROUND_COMPRESSION_LEVEL = 9;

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

export function DesktopLiveView({
  teamId,
  computer,
  leaseId,
  held,
  active = true,
  name,
  targetPlatform,
  screenLocked = false,
  loginWindow = false,
  autoUnlockConfigured = false,
  settingsHref = null,
  onStatus,
}: {
  teamId: string;
  computer: ComputerRecord;
  leaseId: string | null;
  held?: boolean;
  active?: boolean;
  name: string;
  targetPlatform?: MachineOsPlatform;
  screenLocked?: boolean;
  loginWindow?: boolean;
  autoUnlockConfigured?: boolean;
  settingsHref?: string | null;
  onStatus: (status: DesktopLiveStatus) => void;
}) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<Rfb | null>(null);
  const [status, setStatus] = useState<DesktopLiveStatus>('connecting');
  const [transport, setTransport] = useState<'lan-direct' | 'relay'>('relay');
  const [everLive, setEverLive] = useState(false);
  const everLiveRef = useRef(false);
  const [lastFrame, setLastFrame] = useState<string | null>(() =>
    getDesktopFrameSnapshot(computer.id),
  );
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);
  const quietRetry = useRef(false);
  const lastComputerId = useRef(computer.id);
  if (lastComputerId.current !== computer.id) {
    lastComputerId.current = computer.id;
    everLiveRef.current = false;
    setEverLive(false);
    setLastFrame(getDesktopFrameSnapshot(computer.id));
    setStatus('connecting');
    failures.current = 0;
  }
  const reportStatus = useRef(onStatus);
  reportStatus.current = onStatus;
  const activeRef = useRef(active);
  const prevActiveRef = useRef(active);
  activeRef.current = active;
  const interactive = held ?? leaseId !== null;
  const effectiveInteractive = active && interactive;
  const interactiveRef = useRef(effectiveInteractive);
  interactiveRef.current = effectiveInteractive;
  const leaseIdRef = useRef(leaseId);
  leaseIdRef.current = leaseId;
  const targetPlatformRef = useRef(targetPlatform);
  targetPlatformRef.current = targetPlatform;

  useEffect(() => {
    reportStatus.current(status);
  }, [status]);

  useEffect(() => () => reportStatus.current('connecting'), []);

  useEffect(() => {
    const rfb = rfbRef.current;
    if (prevActiveRef.current && !active) {
      const currentCanvas = host.current?.querySelector('canvas') ?? null;
      const frame = frameOf(currentCanvas);
      if (frame !== null) {
        setLastFrame(frame);
        saveDesktopFrameSnapshot(computer.id, frame);
      }
      if (rfb !== null) releaseRemoteModifiers(rfb);
    }
    prevActiveRef.current = active;
    if (rfb === null) return;
    rfb.viewOnly = !effectiveInteractive;
    rfb.focusOnClick = effectiveInteractive;
    rfb.showDotCursor = effectiveInteractive;
    rfb.qualityLevel = active ? ACTIVE_QUALITY_LEVEL : BACKGROUND_QUALITY_LEVEL;
    rfb.compressionLevel = active ? ACTIVE_COMPRESSION_LEVEL : BACKGROUND_COMPRESSION_LEVEL;
    if (effectiveInteractive && status === 'live') {
      rfb.focus({ preventScroll: true });
    }
  }, [active, computer.id, effectiveInteractive, status]);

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
      const frame = frameOf(canvas ?? target.querySelector('canvas'));
      if (frame !== null) {
        setLastFrame(frame);
        saveDesktopFrameSnapshot(computer.id, frame);
      }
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
    let fallbackTimer: number | null = null;
    const clearFallbackTimer = () => {
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };
    let pendingLocalClipboard: string | null = null;
    let clipboardFlush: Promise<void> | null = null;
    // Remote -> local clipboard sync: lib/clipboard.ts writes through navigator.clipboard.writeText.
    const writeLocalClipboard = async (text: string): Promise<boolean> => {
      return await writeClipboard(text);
    };
    const flushLocalClipboard = (): Promise<void> => {
      if (clipboardFlush !== null) return clipboardFlush;
      clipboardFlush = (async () => {
        for (;;) {
          const text = pendingLocalClipboard;
          if (text === null) return;
          const written = await writeLocalClipboard(text);
          if (!written) return;
          if (pendingLocalClipboard === text) pendingLocalClipboard = null;
        }
      })().finally(() => {
        clipboardFlush = null;
      });
      return clipboardFlush;
    };
    const connect = async () => {
      try {
        const opened = await openComputerScreen(teamId, computer.id, { kind: 'view' });
        if (cancelled) return;
        const { default: RFB } = await import('@novnc/novnc');
        if (cancelled) return;
        const candidates: {
          url: string;
          wsProtocols: string[];
          transport: 'lan-direct' | 'relay';
        }[] = [
          ...lanDirectCandidateTargets(opened).map((item) => ({
            ...item,
            transport: 'lan-direct' as const,
          })),
          {
            url: computerScreenWsUrl(opened.path),
            wsProtocols: opened.wsProtocols,
            transport: 'relay' as const,
          },
        ];

        const tryCandidate = (index: number) => {
          if (cancelled) return;
          const candidate = candidates[index];
          if (candidate === undefined) {
            lose();
            return;
          }
          clearFallbackTimer();
          setTransport(candidate.transport);
          let connected = false;
          let handedOff = false;
          const next = new RFB(target, candidate.url, {
            wsProtocols: candidate.wsProtocols,
          });
          rfb = next;
          rfbRef.current = next;
          next.viewOnly = !interactiveRef.current;
          next.focusOnClick = interactiveRef.current;
          next.showDotCursor = interactiveRef.current;
          next.qualityLevel = activeRef.current ? ACTIVE_QUALITY_LEVEL : BACKGROUND_QUALITY_LEVEL;
          next.compressionLevel = activeRef.current
            ? ACTIVE_COMPRESSION_LEVEL
            : BACKGROUND_COMPRESSION_LEVEL;
          next.clipViewport = false;
          next.resizeSession = false;
          next.scaleViewport = true;
          next.background = 'transparent';

          const handoffToNext = () => {
            if (cancelled || connected || handedOff) return;
            handedOff = true;
            clearFallbackTimer();
            clearFrameTimer();
            try {
              next.disconnect();
            } catch (disconnectError) {
              void disconnectError;
            }
            if (rfb === next) {
              rfb = null;
              rfbRef.current = null;
            }
            target.replaceChildren();
            tryCandidate(index + 1);
          };

          if (candidate.transport === 'lan-direct' && index + 1 < candidates.length) {
            fallbackTimer = window.setTimeout(handoffToNext, LAN_DIRECT_CONNECT_TIMEOUT_MS);
          }

          const markLive = () => {
            if (cancelled || handedOff) return;
            clearFrameTimer();
            everLiveRef.current = true;
            setEverLive(true);
            setStatus('live');
            keepFrame();
            if (interactiveRef.current) next.focus({ preventScroll: true });
          };
          next.addEventListener('connect', () => {
            if (cancelled || handedOff) return;
            connected = true;
            clearFallbackTimer();
            failures.current = 0;
            canvas = target.querySelector('canvas');
            if (canvas === null || canvasHasPaintedFrame(canvas)) {
              markLive();
              return;
            }
            clearFrameTimer();
            frameTimer = window.setInterval(() => {
              if (cancelled || handedOff) {
                clearFrameTimer();
                return;
              }
              canvas = target.querySelector('canvas');
              if (canvasHasPaintedFrame(canvas)) {
                markLive();
              }
            }, FIRST_FRAME_POLL_MS);
          });
          next.addEventListener('clipboard', (event) => {
            if (cancelled || handedOff) return;
            const rawText = (event as CustomEvent<{ text?: unknown }>).detail?.text;
            if (typeof rawText !== 'string' || rawText.length === 0) return;
            const text = normalizeRemoteClipboardText(rawText);
            pendingLocalClipboard = text;
            void flushLocalClipboard();
          });
          next.addEventListener('disconnect', () => {
            if (cancelled || handedOff) return;
            clearFallbackTimer();
            clearFrameTimer();
            if (!connected && index + 1 < candidates.length) {
              handoffToNext();
              return;
            }
            if (everLiveRef.current) {
              keepFrame();
            } else {
              setLastFrame(getDesktopFrameSnapshot(computer.id));
            }
            if (rfb === next) {
              rfb = null;
              rfbRef.current = null;
            }
            target.replaceChildren();
            lose();
          });
        };

        tryCandidate(0);
      } catch {
        lose();
      }
    };
    const macViewer = isMacViewerPlatform();
    let pasteInFlight = false;
    const syncLocalClipboardToRemote = async (text: string): Promise<void> => {
      const activeLeaseId = leaseIdRef.current;
      if (rfb === null || text.length === 0) return;
      rfb.clipboardPasteFrom(text);
      if (activeLeaseId !== null && hasNonLatin1Chars(text)) {
        try {
          await setComputerClipboard(teamId, computer.id, activeLeaseId, text);
        } catch (err) {
          console.warn('[desktop-live] failed to relay CJK clipboard', err);
        }
      }
    };
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (!activeRef.current) return;
      void flushLocalClipboard();
      if (!interactiveRef.current || rfb === null) return;
      if (macViewer && isMetaModifierKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && (targetPlatformRef.current ?? 'linux') === 'darwin') {
          rfb.sendKey(resolveMetaModifierKeysym(e.code), e.code, true);
        }
        return;
      }
      if (macViewer && (targetPlatformRef.current ?? 'linux') === 'darwin') {
        const combo = resolveMacTargetShortcut(e);
        if (combo !== null) {
          e.preventDefault();
          e.stopPropagation();
          if (combo.isPaste) {
            if (pasteInFlight) return;
            pasteInFlight = true;
            void (async () => {
              try {
                const text = await readClipboard();
                if (cancelled || rfb === null) return;
                await syncLocalClipboardToRemote(text);
                if (cancelled || rfb === null) return;
                sendRemoteKeyCombo(rfb, {
                  modifier: 'cmd',
                  shift: combo.shift,
                  keysym: combo.keysym,
                  code: combo.code,
                });
              } finally {
                pasteInFlight = false;
              }
            })();
            return;
          }
          sendRemoteKeyCombo(rfb, {
            modifier: 'cmd',
            shift: combo.shift,
            keysym: combo.keysym,
            code: combo.code,
          });
          return;
        }
      }
      const action = resolveRemoteShortcut(e, {
        macViewer,
        targetPlatform: targetPlatformRef.current ?? 'linux',
      });
      if (action.kind === 'block') {
        e.preventDefault();
        e.stopPropagation();
        releaseRemoteModifiers(rfb);
        return;
      }
      if (action.kind === 'remap') {
        e.preventDefault();
        e.stopPropagation();
        if (action.isPaste) {
          if (pasteInFlight) return;
          pasteInFlight = true;
          void (async () => {
            try {
              const text = await readClipboard();
              if (cancelled || rfb === null) return;
              await syncLocalClipboardToRemote(text);
              if (cancelled || rfb === null) return;
              sendRemoteKeyCombo(rfb, {
                modifier: 'ctrl',
                shift: action.shift,
                keysym: action.keysym,
                code: action.code,
              });
            } finally {
              pasteInFlight = false;
            }
          })();
          return;
        }
        sendRemoteKeyCombo(rfb, {
          modifier: 'ctrl',
          shift: action.shift,
          keysym: action.keysym,
          code: action.code,
        });
        return;
      }
      if (action.kind === 'paste') {
        e.preventDefault();
        e.stopPropagation();
        if (pasteInFlight) return;
        pasteInFlight = true;
        void (async () => {
          try {
            const text = await readClipboard();
            if (cancelled || rfb === null) return;
            await syncLocalClipboardToRemote(text);
            if (cancelled || rfb === null) return;
            sendRemoteKeyCombo(rfb, {
              modifier: action.modifier,
              keysym: action.keysym,
              code: action.code,
            });
          } finally {
            pasteInFlight = false;
          }
        })();
      }
    };
    const onKeyUpCapture = (e: KeyboardEvent) => {
      if (!activeRef.current || !interactiveRef.current || rfb === null) return;
      if (macViewer && isMetaModifierKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        if ((targetPlatformRef.current ?? 'linux') === 'darwin') {
          rfb.sendKey(resolveMetaModifierKeysym(e.code), e.code, false);
        } else {
          releaseRemoteModifiers(rfb);
        }
      }
    };
    const onPointerDownCapture = () => {
      if (!activeRef.current) return;
      void flushLocalClipboard();
    };
    const onPasteCapture = (e: ClipboardEvent) => {
      if (!activeRef.current) return;
      void flushLocalClipboard();
      if (!interactiveRef.current || rfb === null || pasteInFlight) return;
      const text = e.clipboardData?.getData('text/plain');
      if (typeof text === 'string' && text.length > 0) {
        void syncLocalClipboardToRemote(text);
      }
    };
    const onBlurCapture = () => {
      if (rfb !== null) releaseRemoteModifiers(rfb);
    };
    target.addEventListener('keydown', onKeyDownCapture, { capture: true });
    target.addEventListener('keyup', onKeyUpCapture, { capture: true });
    target.addEventListener('pointerdown', onPointerDownCapture, { capture: true });
    target.addEventListener('paste', onPasteCapture, { capture: true });
    target.addEventListener('blur', onBlurCapture, { capture: true });
    void connect();
    return () => {
      cancelled = true;
      target.removeEventListener('keydown', onKeyDownCapture, { capture: true });
      target.removeEventListener('keyup', onKeyUpCapture, { capture: true });
      target.removeEventListener('pointerdown', onPointerDownCapture, { capture: true });
      target.removeEventListener('paste', onPasteCapture, { capture: true });
      target.removeEventListener('blur', onBlurCapture, { capture: true });
      clearFallbackTimer();
      clearFrameTimer();
      window.clearTimeout(retry);
      if (everLiveRef.current) keepFrame();
      rfbRef.current = null;
      rfb?.disconnect();
      target.replaceChildren();
    };
  }, [teamId, computer.id, attempt]);

  const reconnect = () => {
    failures.current = 0;
    setAttempt((n) => n + 1);
  };

  const lockDetail = loginWindow
    ? t(
        '当前处于冷启动 FileVault 或系统登录窗口（尚未进入用户桌面会话），请先在物理机完成首次开机登录。',
      )
    : autoUnlockConfigured
      ? t(
          '已开启本机 macOS Keychain 自动解锁，点击「重新连接」即可通过 Apple ARD 恢复会话；若刚重启处于 FileVault 界面，请先在物理机完成首次登录。',
        )
      : t(
          '请先解锁该 Mac，或在该 Mac 的「设置 → 执行机」中开启「记住本机解锁密码（仅存于本机 macOS Keychain，绝不上传服务端）」自动解锁；冷启动 FileVault 需先在物理机首次登录。',
        );

  return (
    <div
      data-testid={active ? 'desktop-live' : 'desktop-live-warm'}
      data-active={active ? 'true' : 'false'}
      data-computer-id={computer.id}
      data-status={status}
      data-transport={transport}
      data-interactive={effectiveInteractive ? 'true' : 'false'}
      data-locked={screenLocked ? 'true' : undefined}
      aria-hidden={active ? undefined : true}
      className={cn(
        'absolute inset-0 overflow-hidden bg-(--screen-letterbox)',
        effectiveInteractive && 'ring-2 ring-foreground ring-inset',
        !active && 'invisible pointer-events-none',
      )}
    >
      {lastFrame !== null && status !== 'live' && (
        <img
          alt=""
          aria-hidden="true"
          draggable={false}
          data-testid={active ? 'desktop-live-last-frame' : undefined}
          src={lastFrame}
          className={cn(
            'absolute inset-0 size-full object-contain',
            status === 'connecting' ? 'opacity-85' : 'opacity-35',
          )}
        />
      )}
      <div
        ref={host}
        role="img"
        aria-label={t('{name} 的屏幕', { name })}
        data-testid={active ? 'desktop-live-screen' : undefined}
        className={cn(
          'absolute inset-0 [&_canvas]:outline-none',
          status !== 'live' && 'invisible',
          effectiveInteractive ? 'cursor-none touch-none' : 'pointer-events-none',
        )}
      />
      {active && status !== 'live' && (
        <div
          data-testid="desktop-live-notice"
          data-slot="lightbox-controls"
          className="absolute inset-0 grid place-items-center px-6 text-center text-ui text-(--lightbox-ink)"
        >
          {status === 'connecting' ? (
            <span className="flex items-center gap-2 rounded-full bg-(--screen-letterbox)/75 px-3 py-1">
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
      {active && screenLocked && (
        <div
          role="status"
          data-testid="desktop-live-lock-banner"
          data-login-window={loginWindow ? 'true' : undefined}
          className="absolute inset-x-3 top-3 z-10 flex flex-col gap-2 rounded-(--radius-sheet) border border-border bg-background/95 p-3 text-left text-ui text-foreground shadow-(--sheet-edge)"
        >
          <div className="flex items-start gap-2">
            <Lock aria-hidden="true" className="mt-0.5 size-4 flex-none text-foreground" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span data-testid="desktop-live-lock-title" className="font-medium text-foreground">
                {t('检测到远端 Mac 处于锁屏状态，桌面画面与键鼠接管可能受限')}
              </span>
              <span
                data-testid="desktop-live-lock-detail"
                className="text-caption text-content-secondary"
              >
                {lockDetail}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 pl-6">
            <Button
              variant="secondary"
              size="sm"
              data-testid="desktop-lock-banner-reconnect"
              className="px-3 pointer-coarse:h-11"
              onClick={reconnect}
            >
              {t('重新连接')}
            </Button>
            {settingsHref !== null && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="desktop-lock-banner-settings"
                className="px-3 pointer-coarse:h-11"
                render={<Link to={settingsHref}>{t('前往设置')}</Link>}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
