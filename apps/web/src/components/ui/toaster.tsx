'use client';

import type { CSSProperties } from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  type ExternalToast,
  Toaster as Sonner,
  toast as sonnerToast,
  type ToasterProps,
} from 'sonner';
import { useI18n } from '../../i18n/provider.js';
import { registerDemoToastSink } from '../../lib/demo-toast-sink.js';
import { describeErrorForToast } from '../../lib/error-copy.js';
import { markErrorSurfaced } from '../../lib/mutation-error-report.js';
import { RingSpinner } from './ring-spinner.js';

type ToastTitle = Parameters<typeof sonnerToast>[0];
type ToastKind = 'message' | 'error' | 'success' | 'info' | 'warning';

function collapsing(
  kind: ToastKind,
  title: ToastTitle,
  data?: ExternalToast,
): ExternalToast | undefined {
  if (typeof title !== 'string') return data;
  if (data?.id !== undefined || data?.action !== undefined || data?.cancel !== undefined)
    return data;
  const description = typeof data?.description === 'string' ? data.description : '';
  return { ...data, id: JSON.stringify([kind, title, description]) };
}

const liveToastIds = new Map<string | number, string>();
let toastGeneration = 0;

function retireToastId(base: string | number, id: string): void {
  if (liveToastIds.get(base) === id) liveToastIds.delete(base);
}

function generational(data?: ExternalToast): ExternalToast | undefined {
  const base = data?.id;
  if (data === undefined || base === undefined) return data;
  let id = liveToastIds.get(base);
  if (id === undefined) {
    toastGeneration += 1;
    id = `${String(base)}#${toastGeneration}`;
    liveToastIds.set(base, id);
  }
  const liveId = id;
  return {
    ...data,
    id: liveId,
    onDismiss: (shown) => {
      retireToastId(base, liveId);
      data.onDismiss?.(shown);
    },
    onAutoClose: (shown) => {
      retireToastId(base, liveId);
      data.onAutoClose?.(shown);
    },
  };
}

function shown(kind: ToastKind, title: ToastTitle, data?: ExternalToast) {
  const persistent =
    (kind === 'error' || data?.action !== undefined) && data?.duration === undefined
      ? { ...data, duration: Number.POSITIVE_INFINITY }
      : data;
  return generational(collapsing(kind, title, persistent));
}

export const toast = Object.assign(
  (title: ToastTitle, data?: ExternalToast) => sonnerToast(title, shown('message', title, data)),
  {
    error: (title: ToastTitle, data?: ExternalToast) =>
      sonnerToast.error(title, shown('error', title, data)),
    success: (title: ToastTitle, data?: ExternalToast) =>
      sonnerToast.success(title, shown('success', title, data)),
    info: (title: ToastTitle, data?: ExternalToast) =>
      sonnerToast.info(title, shown('info', title, data)),
    warning: (title: ToastTitle, data?: ExternalToast) =>
      sonnerToast.warning(title, shown('warning', title, data)),
    dismiss: (id?: string | number) => {
      if (id === undefined) {
        liveToastIds.clear();
        return sonnerToast.dismiss();
      }
      const liveId = liveToastIds.get(id);
      if (liveId === undefined) return sonnerToast.dismiss(id);
      liveToastIds.delete(id);
      return sonnerToast.dismiss(liveId);
    },
  },
);

export function toastError(title: string, error: unknown): void {
  markErrorSurfaced(error);
  const reason = describeErrorForToast(error);
  toast.error(title, reason !== null && reason !== title ? { description: reason } : undefined);
}

export function toastSuccess(title: string, action?: { label: string; onClick: () => void }): void {
  toast.success(title, action ? { action } : undefined);
}

function useSonnerTheme(): ToasterProps['theme'] {
  const [theme, setTheme] = useState<ToasterProps['theme']>(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('light')
      ? 'light'
      : 'dark',
  );
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(document.documentElement.classList.contains('light') ? 'light' : 'dark');
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

function Toaster({ ...props }: ToasterProps) {
  const theme = useSonnerTheme();
  const { t } = useI18n();
  const closeLabel = t('关闭');
  const rootRef = useRef<HTMLDivElement>(null);
  const [icons, setIcons] = useState<ToasterProps['icons']>(undefined);
  useEffect(() => {
    let active = true;
    void import('./toaster-view.js').then((view) => {
      if (active) setIcons(view.createToasterIcons(<RingSpinner className="size-5" />));
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const stampTitles = () => {
      for (const button of root.querySelectorAll<HTMLButtonElement>(
        '[data-sonner-toast] [data-close-button]',
      )) {
        if (button.getAttribute('title') !== closeLabel) button.setAttribute('title', closeLabel);
      }
    };
    stampTitles();
    const observer = new MutationObserver(stampTitles);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [closeLabel]);
  useEffect(() => registerDemoToastSink((message) => toast(message)), []);
  return (
    <div ref={rootRef} className="contents">
      <Sonner
        theme={theme}
        closeButton
        containerAriaLabel={t('通知')}
        position="top-center"
        offset={{ top: 16 }}
        mobileOffset={{ top: 'calc(var(--titlebar-safe-top, 0px) + 66px)', left: 16, right: 16 }}
        className="group"
        icons={icons}
        style={
          {
            '--normal-bg': 'var(--popover)',
            '--normal-text': 'var(--popover-foreground)',
            '--normal-border': 'var(--border)',
            '--border-radius': 'var(--radius-card)',
          } as CSSProperties
        }
        toastOptions={{
          closeButtonAriaLabel: closeLabel,
          classNames: {
            toast:
              'grid! grid-cols-[auto_1fr_auto]! items-center! gap-x-2! gap-y-2! border-0! p-4! font-sans! shadow-(--popover-edge)!',
            icon: 'col-start-1 row-start-1 m-0!',
            content: 'col-start-2 row-start-1',
            title: 'text-ui font-medium! text-foreground!',
            description: 'text-ui text-content-secondary',
            actionButton:
              'col-start-2 row-start-2 ms-0! h-7! pointer-coarse:h-11! justify-self-start rounded-full! bg-tonal! px-3! text-ui! font-medium! text-foreground! transition-none! hover:bg-(--menu-hover)! active:bg-(--menu-press)!',
            closeButton:
              'static! col-start-3 row-start-1 size-7! pointer-coarse:size-11! transform-none! rounded-(--radius-control)! border-0! bg-transparent! text-foreground! transition-none! hover:bg-(--menu-hover)! active:bg-(--menu-press)!',
          },
        }}
        {...props}
      />
    </div>
  );
}

export { Toaster, useSonnerTheme };
