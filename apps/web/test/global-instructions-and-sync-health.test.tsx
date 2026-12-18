import type { TeamGlobalInstructionsRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { SyncHealthBanner } from '../src/components/sync-health-banner.js';
import type { MachineRow as MachineRowModel } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { GlobalInstructionsCard } from '../src/resources/global-instructions-card.js';
import { MachineDetailView } from '../src/resources/machine-detail-view.js';
import { MachineRowView } from '../src/resources/machine-row.js';
import { descendants, ElementNode, installDom, TestEvent } from './mini-dom.js';

const mockUpdateGiMutate = vi.fn();
const mockResolveGiMutate = vi.fn();
const mockCleanBrokenSymlinksMutate = vi.fn();
let mockGiRecord: TeamGlobalInstructionsRecord | undefined;

vi.mock('../src/api/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/hooks.js')>();
  return {
    ...actual,
    useTeamGlobalInstructions: () => ({
      data: mockGiRecord,
      isPending: false,
      isError: false,
      error: null,
    }),
    useCheckRuntimeUpdates: () => ({ isPending: false, mutate: vi.fn() }),
    useApiMutations: () => ({
      updateGlobalInstructions: { isPending: false, mutate: mockUpdateGiMutate },
      resolveGlobalInstructionsConflict: { isPending: false, mutate: mockResolveGiMutate },
      cleanBrokenSymlinks: { isPending: false, mutate: mockCleanBrokenSymlinksMutate },
      patchMachine: { isPending: false, mutate: vi.fn() },
      deleteMachine: { isPending: false, mutate: vi.fn() },
    }),
  };
});

vi.mock('../src/api/runner-runtimes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/runner-runtimes.js')>();
  return {
    ...actual,
    useAlignMachineRuntimes: () => ({ isPending: false, mutate: vi.fn() }),
  };
});

let activeRoot: Root | null = null;

function mount(node: ReactNode): ElementNode {
  const { host } = installDom();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(host as unknown as Element);
  activeRoot = root;
  flushSync(() => {
    root.render(
      h(
        QueryClientProvider,
        { client: qc },
        h(
          MemoryRouter,
          null,
          h(
            I18nProvider,
            null,
            h(
              LiveDataContext.Provider,
              { value: { live: true, teamId: 't-1' } as never },
              node,
            ),
          ),
        ),
      ),
    );
  });
  return host;
}

function findByTestId(root: ElementNode, id: string): ElementNode | undefined {
  return descendants(root).find((el) => el.getAttribute('data-testid') === id);
}

afterEach(() => {
  if (activeRoot !== null) {
    flushSync(() => activeRoot?.unmount());
    activeRoot = null;
  }
  mockUpdateGiMutate.mockReset();
  mockResolveGiMutate.mockReset();
  mockCleanBrokenSymlinksMutate.mockReset();
  mockGiRecord = undefined;
});

describe('global instructions conflict resolver and machine sync health UI', () => {
  it('renders conflict diff preview and fires one-click keep_canonical and use_machine mutations', () => {
    mockGiRecord = {
      teamId: 't-1',
      content: '# MacBook Rules\nAlways run verification.',
      contentHash: 'hash-mb',
      updatedAt: Date.now() - 60_000,
      updatedByMachineId: 'm-mb',
      conflicts: [
        {
          id: 'c-tw',
          machineId: 'm-tw',
          machineName: 'tw-dev',
          sourcePath: '~/.agents/claude/CLAUDE.md',
          content: '# Tw-Dev Shorter Rules',
          contentHash: 'hash-tw',
          baseHash: null,
          detectedAt: Date.now() - 10_000,
        },
      ],
    };

    const root = mount(h(GlobalInstructionsCard, { teamId: 't-1', live: true }));
    expect(findByTestId(root, 'global-instructions-conflict-badge')).toBeDefined();
    expect(findByTestId(root, 'gi-conflict-m-tw')).toBeDefined();

    const keepBtn = findByTestId(root, 'gi-resolve-keep-m-tw')!;
    flushSync(() => {
      keepBtn.dispatchEvent(new TestEvent('click'));
    });
    expect(mockResolveGiMutate).toHaveBeenCalledWith(
      { resolution: 'keep_canonical', conflictId: 'c-tw' },
      expect.any(Object),
    );

    const useBtn = findByTestId(root, 'gi-resolve-use-m-tw')!;
    flushSync(() => {
      useBtn.dispatchEvent(new TestEvent('click'));
    });
    expect(mockResolveGiMutate).toHaveBeenCalledWith(
      { resolution: 'use_machine', conflictId: 'c-tw' },
      expect.any(Object),
    );
  });

  it('surfaces SyncHealthBanner when affected, flags anomaly in MachineRowView, and expands warnings and broken symlinks in MachineDetailView', () => {
    const machineWithIssues: MachineRowModel = {
      id: 'm-mb',
      kind: 'local',
      displayName: 'MacBook', registeredName: 'MacBook',
      online: true,
      enabledRuntimes: ['claude'],
      syncHealth: {
        syncedAt: Date.now() - 5_000,
        syncedSkillsCount: 12,
        syncedMcpCount: 6,
        globalInstructionsStatus: 'conflict',
        warnings: ['skipped malformed config'],
        brokenSymlinks: ['~/.claude/skills/options-prototype'],
      },
    };
    const healthyMachine: MachineRowModel = {
      id: 'm-mini',
      kind: 'remote',
      displayName: 'Mac mini', registeredName: 'Mac mini',
      online: true,
      enabledRuntimes: ['claude'],
      syncHealth: {
        syncedAt: Date.now() - 5_000,
        syncedSkillsCount: 12,
        syncedMcpCount: 6,
        globalInstructionsStatus: 'synced',
        warnings: [],
        brokenSymlinks: [],
      },
    };

    const bannerRoot = mount(
      h(SyncHealthBanner, { machines: [machineWithIssues, healthyMachine] }),
    );
    expect(findByTestId(bannerRoot, 'sync-health-banner')).toBeDefined();
    flushSync(() => activeRoot?.unmount());
    activeRoot = null;

    const compactIssueRow = mount(
      h(MachineRowView, {
        machine: machineWithIssues,
        machines: [machineWithIssues, healthyMachine],
        isDefault: true,
      }),
    );
    expect(findByTestId(compactIssueRow, 'machine-sync-anomaly')).toBeDefined();
    expect(findByTestId(compactIssueRow, 'machine-sync-health')).toBeUndefined();
    flushSync(() => activeRoot?.unmount());
    activeRoot = null;

    const compactHealthyRow = mount(
      h(MachineRowView, {
        machine: healthyMachine,
        machines: [machineWithIssues, healthyMachine],
        isDefault: false,
      }),
    );
    expect(findByTestId(compactHealthyRow, 'machine-sync-anomaly')).toBeUndefined();
    flushSync(() => activeRoot?.unmount());
    activeRoot = null;

    const detailRoot = mount(
      h(MachineDetailView, {
        machine: machineWithIssues,
        machines: [machineWithIssues, healthyMachine],
        isDefault: true,
        onBack: vi.fn(),
      }),
    );
    expect(findByTestId(detailRoot, 'machine-sync-health')).toBeDefined();
    expect(findByTestId(detailRoot, 'machine-gi-status')).toBeDefined();
    const toggle = findByTestId(detailRoot, 'machine-sync-issues-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    flushSync(() => {
      toggle.dispatchEvent(new TestEvent('click'));
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const detail = findByTestId(detailRoot, 'machine-sync-issues-detail')!;
    expect(detail.textContent).toContain('skipped malformed config');
    expect(detail.textContent).toContain('~/.claude/skills/options-prototype');

    const cleanBtn = findByTestId(detailRoot, 'machine-clean-broken-symlinks-btn')!;
    expect(cleanBtn.hasAttribute('disabled')).toBe(false);
    flushSync(() => {
      cleanBtn.dispatchEvent(new TestEvent('click'));
    });
    expect(mockCleanBrokenSymlinksMutate).toHaveBeenCalledWith(
      { machineId: 'm-mb' },
      expect.any(Object),
    );
    flushSync(() => activeRoot?.unmount());
    activeRoot = null;

    const offlineDetailRoot = mount(
      h(MachineDetailView, {
        machine: { ...machineWithIssues, id: 'm-off', online: false },
        machines: [machineWithIssues, healthyMachine],
        isDefault: false,
        onBack: vi.fn(),
      }),
    );
    flushSync(() => {
      findByTestId(offlineDetailRoot, 'machine-sync-issues-toggle')!.dispatchEvent(
        new TestEvent('click'),
      );
    });
    const offlineCleanBtn = findByTestId(offlineDetailRoot, 'machine-clean-broken-symlinks-btn')!;
    expect(offlineCleanBtn.hasAttribute('disabled')).toBe(true);
    expect(findByTestId(offlineDetailRoot, 'machine-clean-broken-symlinks-offline')).toBeDefined();
  });
});
