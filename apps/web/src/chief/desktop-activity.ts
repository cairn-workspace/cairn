import { useEffect, useState } from 'react';
import { useChiefThreads } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { desktopActivity } from '../desktop-shell.js';
import { threadTurnInFlight } from './orchestration-inflight.js';

const OPEN_DIALOG = '[role="dialog"], [role="alertdialog"]';

function useDialogOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    const read = (): void => setOpen(document.querySelector(OPEN_DIALOG) !== null);
    const schedule = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        read();
        return;
      }
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        read();
      });
    };
    read();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role'],
    });
    return () => {
      observer.disconnect();
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
    };
  }, [enabled]);
  return open;
}

function countUnsentDrafts(): number {
  let count = 0;
  for (const el of document.querySelectorAll('textarea')) {
    if (el.value.trim() !== '') count += 1;
  }
  return count;
}

function useUnsentDraftCount(enabled: boolean): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    const sync = (): void => setCount(countUnsentDrafts());
    const schedule = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        sync();
        return;
      }
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
    };
    sync();
    document.addEventListener('input', schedule, true);
    return () => {
      document.removeEventListener('input', schedule, true);
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
    };
  }, [enabled]);
  return count;
}

export function useDesktopActivityReport(): void {
  const bridge = desktopActivity();
  const { live, teamId } = useLiveData();
  const threads = useChiefThreads(teamId, live && bridge !== null);
  const activeAgentTurns = (threads.data ?? []).filter(threadTurnInFlight).length;
  const turnInFlight = activeAgentTurns > 0;
  const dialogOpen = useDialogOpen(bridge !== null);
  const unsentDraftCount = useUnsentDraftCount(bridge !== null);
  useEffect(() => {
    bridge?.report({
      turnInFlight,
      dialogOpen,
      activeAgentTurns,
      unsentDraftCount,
    });
  }, [bridge, turnInFlight, dialogOpen, activeAgentTurns, unsentDraftCount]);
}
