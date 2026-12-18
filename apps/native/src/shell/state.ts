import { computed, signal } from 'nsh';
import { type HostTarget, resolveTarget } from '../core/hosts.js';
import type { Lang } from './copy.js';
import { hostFile } from './hostStore.js';

export const lang = signal<Lang>('en');
export const route = signal<string>('/app');
export const webViewMounted = signal(false);
export const webLoading = signal(false);
export const bootError = signal<string | null>(null);

export const hostTarget = computed<HostTarget>(() => resolveTarget(hostFile().hosts));
export const hostOrigin = computed<string | null>(() => {
  const target = hostTarget();
  return target.kind === 'remote' ? target.url : null;
});
export const hostName = computed<string | null>(() => {
  const target = hostTarget();
  if (target.kind !== 'remote') return null;
  return hostFile().hosts.remotes.find((r) => r.id === target.id)?.name ?? null;
});

export type UpdateView =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'current'; version: string }
  | { status: 'available'; version: string }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'ready'; version: string }
  | { status: 'installing'; version: string }
  | { status: 'error'; message: string };

export const updateView = signal<UpdateView>({ status: 'idle' });
