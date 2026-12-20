import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { fetchWithSession } from '../api/auth.js';
import { Skeleton } from '../components/ui/skeleton.js';

const THUMB_SKELETON_DELAY_MS = 200;

export const THUMB_MAX_BYTES = 256 * 1024;

export function deliverableHref(id: string): string {
  return `/api/attachments/${encodeURIComponent(id)}?download=1`;
}

export function pageThumbnailHref(id: string): string {
  return `/api/attachments/${encodeURIComponent(id)}/thumbnail`;
}

export function usePageHtml(id: string | null, enabled = true) {
  return useQuery({
    queryKey: ['deliverable-html', id],
    enabled: enabled && id !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    select: classifyPage,
    queryFn: async () => {
      const res = await fetchWithSession(deliverableHref(id ?? ''));
      if (!res.ok) throw new Error(`page ${res.status}`);
      return res.text();
    },
  });
}

const ACTIVE_TAGS = new Set([
  'script',
  'noscript',
  'iframe',
  'frame',
  'object',
  'embed',
  'applet',
  'portal',
]);

const SCRIPT_URL = /(?:java|vb)script:/;

function activeIn(root: ParentNode): boolean {
  for (const el of root.querySelectorAll('*')) {
    if (ACTIVE_TAGS.has(el.localName.toLowerCase())) return true;
    for (const attr of el.attributes) {
      if (attr.name.toLowerCase().startsWith('on')) return true;
      if (SCRIPT_URL.test(attr.value.replace(/[\t\n\r]/g, '').toLowerCase())) return true;
    }
    if (el instanceof HTMLTemplateElement && activeIn(el.content)) return true;
  }
  return false;
}

function classifyPage(html: string): { html: string; scripted: boolean } {
  return { html, scripted: activeIn(new DOMParser().parseFromString(html, 'text/html')) };
}

export function PageThumb({ src, onFail }: { src: string; onFail: () => void }) {
  const [loaded, setLoaded] = useState(false);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setWaiting(true), THUMB_SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div
      aria-hidden="true"
      data-testid="made-row-thumb"
      className="relative size-full overflow-hidden rounded-(--radius-tile) border border-border bg-(--page-preview)"
    >
      {!loaded && waiting && <Skeleton className="absolute inset-0 rounded-none" />}
      <img
        src={src}
        alt=""
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={onFail}
        className={`size-full object-cover object-top ${loaded ? '' : 'opacity-0'}`}
      />
    </div>
  );
}
