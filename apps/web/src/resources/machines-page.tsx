import { Monitor, Plus } from 'lucide-react';
import { useCallback, useContext, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useInstance, useMachines } from '../api/hooks.js';
import { mapMachines } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { EmptyState } from '../components/empty-state.js';
import { QueryBoundary } from '../components/query-state.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { EmbeddedShell, PageShell, useEmbeddedShellActive } from '../pages/shell.js';
import { CreateMachineDialog } from './create-machine-dialog.js';
import { DesktopHostPanel } from './desktop-host-panel.js';
import { MACHINES_HREF } from './hrefs.js';
import { MachineDetailView } from './machine-detail-view.js';
import { orderMachines } from './machine-order.js';
import { MachineRowView } from './machine-row.js';

export function MachinesPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live, teamId } = useLiveData();
  const active = useEmbeddedShellActive();
  const shell = useContext(EmbeddedShell);
  const setBreadcrumbTail = shell?.setBreadcrumbTail;
  const machinesQ = useMachines(teamId, live);
  const rawMachines = live
    ? mapMachines(machinesQ.data ?? [])
    : (fixture.resources?.machines ?? []);
  const instanceQ = useInstance(live);
  const defaultMachineId = live
    ? (instanceQ.data?.instance?.defaultMachineId ?? null)
    : (rawMachines.find((machine) => machine.isDefault === true)?.id ?? null);
  const machines = orderMachines(rawMachines, defaultMachineId);
  const [addOpen, setAddOpen] = useState(false);

  const selectedId = searchParams.get('item');
  const activeMachine =
    selectedId !== null && selectedId !== ''
      ? machines.find((machine) => machine.id === selectedId)
      : undefined;

  const openMachine = useCallback(
    (id: string) => {
      const next = new URLSearchParams(searchParams);
      next.set('item', id);
      next.delete('machine');
      setSearchParams(next);
    },
    [searchParams, setSearchParams],
  );

  const closeMachine = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('item');
    setSearchParams(next);
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    if (activeMachine === undefined) {
      setBreadcrumbTail?.(null);
      return;
    }
    setBreadcrumbTail?.({ label: activeMachine.displayName, onBack: closeMachine });
    return () => setBreadcrumbTail?.(null);
  }, [activeMachine, closeMachine, setBreadcrumbTail]);

  const targetMachineId = searchParams.get('machine');
  useEffect(() => {
    if (activeMachine !== undefined || targetMachineId === null || targetMachineId === '') return;
    const node = document.querySelector<HTMLElement>(
      `[data-machine-id="${CSS.escape(targetMachineId)}"]`,
    );
    node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeMachine, targetMachineId, machines.length]);

  const noMachines = (
    <EmptyState
      testId="resource-empty"
      className="mt-6"
      icon={Monitor}
      title={t('尚无执行机')}
      action={{ label: t('添加执行机'), onClick: () => setAddOpen(true) }}
    />
  );

  return (
    <PageShell
      route={MACHINES_HREF}
      title={t('执行机')}
      selected={MACHINES_HREF}
      fixture={fixture}
      bleed
    >
      <div
        data-testid="machines-scroll"
        className="flex w-full min-w-0 flex-col gap-3 px-4 pt-1 pb-6"
      >
        {activeMachine !== undefined ? (
          <MachineDetailView
            machine={activeMachine}
            machines={machines}
            isDefault={activeMachine.id != null && activeMachine.id === defaultMachineId}
            onBack={closeMachine}
            onDeleted={closeMachine}
          />
        ) : (
          <>
            <QueryBoundary
              query={live ? machinesQ : undefined}
              isEmpty={machines.length === 0}
              loadingLabel={t('正在加载执行机')}
              errorTitle={t('执行机未能加载')}
              className="mt-6"
              empty={noMachines}
            >
              <SettingsPanel
                header={
                  <div className="flex w-full items-center justify-between gap-3">
                    <h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('已接入的执行机')}</h2>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="machines-add-btn"
                      className="pointer-coarse:h-11"
                      onClick={() => setAddOpen(true)}
                    >
                      <Plus aria-hidden strokeWidth={1.75} />
                      {t('添加执行机')}
                    </Button>
                  </div>
                }
              >
                <div data-testid="machine-list" className="flex min-w-0 flex-col">
                  {machines.map((machine) => {
                    const rowId = machine.id;
                    return (
                      <MachineRowView
                        key={rowId ?? machine.registeredName}
                        machine={machine}
                        machines={machines}
                        isDefault={rowId != null && rowId === defaultMachineId}
                        highlighted={rowId != null && rowId === targetMachineId}
                        {...(rowId != null ? { onOpen: () => openMachine(rowId) } : {})}
                      />
                    );
                  })}
                </div>
              </SettingsPanel>
            </QueryBoundary>
            <DesktopHostPanel />
          </>
        )}
      </div>
      <CreateMachineDialog
        open={addOpen && active}
        onClose={() => setAddOpen(false)}
        teamId={teamId}
      />
    </PageShell>
  );
}
