import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostBridge, DesktopHostStatus, DiscoveredLanHost } from '../src/desktop-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { deduplicateLanHosts } from '../src/resources/lan-discovery.js';

const mockState = vi.hoisted(() => ({
  lanHosts: [] as DiscoveredLanHost[],
  tailnetPeers: [] as Array<{
    id: string;
    instanceId?: string;
    name: string;
    os: string;
    readiness: string;
    enrolledMachineId: string | null;
    lastSeen: number | null;
    reason: string | null;
  }>,
}));

vi.mock('@base-ui/react/dialog', () => {
  const passThrough =
    (tag: string) =>
    ({
      children,
      initialFocus: _initialFocus,
      finalFocus: _finalFocus,
      keepMounted: _keepMounted,
      forceRender: _forceRender,
      ...rest
    }: {
      children?: ReactNode;
      initialFocus?: unknown;
      finalFocus?: unknown;
      keepMounted?: unknown;
      forceRender?: unknown;
      [key: string]: unknown;
    }) =>
      createElement(tag, rest, children);

  const Dialog = {
    Root: ({ children, open = true }: { children?: ReactNode; open?: boolean }) =>
      open ? createElement('div', { 'data-mock-dialog-root': 'true' }, children) : null,
    Trigger: passThrough('button'),
    Portal: ({ children }: { children?: ReactNode }) => children ?? null,
    Backdrop: passThrough('div'),
    Popup: passThrough('div'),
    Title: passThrough('h2'),
    Description: passThrough('p'),
    Close: ({ children }: { children?: ReactNode }) => children ?? null,
  };
  return { Dialog };
});

vi.mock('../src/resources/lan-discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/resources/lan-discovery.js')>();
  return {
    ...actual,
    useLanDiscovery: () => ({
      hosts: mockState.lanHosts,
      loading: false,
      refresh: () => {},
    }),
  };
});

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: true, teamId: 'team-1' }),
}));

vi.mock('../src/api/hooks.js', () => ({
  useMachines: () => ({ data: [], isPending: false }),
  useTailscaleAccess: () => ({ data: { state: 'not-installed', url: null, consentUrl: null }, isError: false, refetch: vi.fn() }),
  useRemoteRoutes: () => ({ data: { routes: [] }, isPending: false }),
  useTailnetDiscovery: () => ({
    data: { state: 'ready', peers: mockState.tailnetPeers },
    isLoading: false,
    isError: false,
  }),
  useEnableTailscaleAccess: () => ({ isPending: false, mutate: vi.fn() }),
  useApproveMachineEnrollment: () => ({ isPending: false, mutate: vi.fn() }),
  useTailnetBootstrap: () => ({ start: { mutate: vi.fn(), isPending: false } }),
}));

vi.mock('../src/components/ui/toaster.js', () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

import { CreateMachineDialog } from '../src/resources/create-machine-dialog.js';
import { HostChangeDialog } from '../src/resources/host-change-dialog.js';

describe('web LAN mDNS auto-discovery UI & deduplication (s210)', () => {
  afterEach(() => {
    mockState.lanHosts = [];
    mockState.tailnetPeers = [];
  });

  it('deduplicates duplicate LAN instanceIds, saved origins, and Tailscale peers', () => {
    const hosts: DiscoveredLanHost[] = [
      {
        instanceId: 'env-1',
        hostName: 'tw-dev',
        address: '192.168.1.10',
        port: 8787,
        url: 'http://192.168.1.10:8787',
        version: '1.0.0',
        source: 'lan',
      },
      {
        instanceId: 'env-1',
        hostName: 'tw-dev',
        address: '192.168.1.11',
        port: 8787,
        url: 'http://192.168.1.11:8787',
        version: '1.0.0',
        source: 'lan',
      },
      {
        instanceId: 'env-ts',
        hostName: 'studio-mini',
        address: '192.168.1.20',
        port: 8787,
        url: 'http://192.168.1.20:8787',
        version: '1.0.0',
        source: 'lan',
      },
      {
        instanceId: 'env-saved',
        hostName: 'saved-box',
        address: '192.168.1.30',
        port: 8787,
        url: 'http://192.168.1.30:8787',
        version: '1.0.0',
        source: 'lan',
      },
    ];

    const result = deduplicateLanHosts(hosts, {
      existingInstanceIds: ['env-ts'],
      existingOrigins: ['http://192.168.1.30:8787/'],
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.instanceId).toBe('env-1');
  });

  it('surfaces discovered LAN hosts inside existing HostChangeDialog and filters saved origins', () => {
    mockState.lanHosts = [
      {
        instanceId: 'env-new-lan',
        hostName: 'mac-mini-lan',
        address: '192.168.1.88',
        port: 8787,
        url: 'http://192.168.1.88:8787',
        version: '1.0.0',
        source: 'lan',
      },
      {
        instanceId: 'env-already-saved',
        hostName: 'saved-remote',
        address: '192.168.1.99',
        port: 8787,
        url: 'http://192.168.1.99:8787',
        version: '1.0.0',
        source: 'lan',
      },
    ];

    const status: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This Mac', url: null },
        { id: 'remote-1', kind: 'remote', name: 'saved-remote', url: 'http://192.168.1.99:8787' },
      ],
      residentSupported: true,
      residentInstalled: false,
      attachedToResident: false,
    };

    const bridge: DesktopHostBridge = {
      status: vi.fn().mockResolvedValue(status),
      addRemote: vi.fn().mockResolvedValue(status),
      removeRemote: vi.fn().mockResolvedValue(status),
      pairRemote: vi.fn().mockResolvedValue('cairn_dev_token'),
      setResident: vi.fn().mockResolvedValue(status),
      discoverLanHosts: vi.fn().mockResolvedValue(mockState.lanHosts),
    };

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(HostChangeDialog, {
          open: true,
          status,
          bridge,
          onClose: () => {},
          onStatus: () => {},
        }),
      ),
    );

    expect(html).toContain('host-change-lan-hosts');
    expect(html).toContain('mac-mini-lan');
    expect(html).toContain('http://192.168.1.88:8787');
    expect(html).not.toContain('lan-host-env-already-saved');
  });

  it('surfaces discovered LAN hosts inside existing CreateMachineDialog and deduplicates Tailscale peers', () => {
    mockState.tailnetPeers = [
      {
        id: 'env-dup-ts',
        instanceId: 'env-dup-ts',
        name: 'studio-mini',
        os: 'darwin',
        readiness: 'ready',
        enrolledMachineId: null,
        lastSeen: null,
        reason: null,
      },
    ];
    mockState.lanHosts = [
      {
        instanceId: 'env-dup-ts',
        hostName: 'studio-mini',
        address: '192.168.1.40',
        port: 8787,
        url: 'http://192.168.1.40:8787',
        version: '1.0.0',
        source: 'lan',
      },
      {
        instanceId: 'env-lan-unique',
        hostName: 'lab-ubuntu',
        address: '192.168.1.41',
        port: 8787,
        url: 'http://192.168.1.41:8787',
        version: '1.0.0',
        source: 'lan',
      },
    ];

    const queryClient = new QueryClient();
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          MemoryRouter,
          null,
          createElement(
            I18nProvider,
            null,
            createElement(CreateMachineDialog, {
              open: true,
              onClose: () => {},
              teamId: 'team-1',
            }),
          ),
        ),
      ),
    );

    expect(html).toContain('create-machine-lan-hosts');
    expect(html).toContain('lab-ubuntu');
    expect(html).toContain('http://192.168.1.41:8787');
    expect(html).not.toContain('create-machine-lan-host-env-dup-ts');
  });
});
