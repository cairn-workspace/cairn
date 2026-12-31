import { effect, signal, Text, View } from "nsh";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import { eligibleBrowserMachines } from "../../lib/local-capabilities";
import { browserForMachine, browserToShow } from "../../lib/machine-surfaces";
import {
  activeTodos,
  activeView,
  bootstrapData,
  computers,
  computersLoading,
  ensureBrowserForMachine,
  selectedBrowserMachineId,
  selfMachineId,
} from "../../store/app-store";
import { errorText } from "../../store/app-store/state";
import { Spinner } from "../../ui/loading";
import { MacButton } from "../../ui/primitives";
import { EmptyState } from "../../ui/search-field";
import { ComputerLive } from "./ComputerLive";

function pickBrowserMachineId(preferredMachineId: string | null, fallbackMachineId: string | null): string | null {
  const online = eligibleBrowserMachines(bootstrapData()?.machines ?? []);
  if (online.length === 0) return null;
  if (preferredMachineId && online.some((m) => m.id === preferredMachineId)) {
    return preferredMachineId;
  }
  if (fallbackMachineId && online.some((m) => m.id === fallbackMachineId)) {
    return fallbackMachineId;
  }
  const selfId = selfMachineId();
  const self = selfId ? online.find((m) => m.id === selfId) : undefined;
  return self?.id ?? online[0]?.id ?? null;
}

export function BrowserTab(props: { active?: boolean }) {
  const launching = signal(false);
  const launchError = signal<string | null>(null);
  const attemptedMachineId = signal<string | null>(null);

  const viewedSession = () => {
    const view = activeView();
    return view.kind === "worker" ? activeTodos().find((todo) => todo.id === view.todoId)?.oarSessionId : null;
  };
  const availableMachines = () => eligibleBrowserMachines(bootstrapData()?.machines ?? []);
  const targetMachineId = () => {
    const fallbackId = browserToShow(computers(), viewedSession())?.machine?.id ?? null;
    return pickBrowserMachineId(selectedBrowserMachineId(), fallbackId);
  };
  const targetMachine = () => availableMachines().find((m) => m.id === targetMachineId()) ?? null;
  const browser = () => {
    const targetId = targetMachineId();
    return targetId
      ? browserForMachine(computers(), targetId, viewedSession())
      : browserToShow(computers(), viewedSession());
  };
  const loadingFirst = () => computersLoading() && computers().length === 0;

  const triggerLaunch = (machineId: string) => {
    if (launching()) return;
    attemptedMachineId.set(machineId);
    launchError.set(null);
    launching.set(true);
    void ensureBrowserForMachine(machineId)
      .catch((err) => {
        launchError.set(errorText(err) || t("rightPanel.browserStartError"));
      })
      .finally(() => {
        launching.set(false);
      });
  };

  const selectMachine = (machineId: string) => {
    if (machineId === targetMachineId() && browser()) return;
    launchError.set(null);
    attemptedMachineId.set(null);
    selectedBrowserMachineId.set(machineId);
  };

  effect(() => {
    if (props.active === false) return;
    if (computersLoading() || browser() || launching() || launchError()) return;
    const target = targetMachineId();
    if (!target || attemptedMachineId() === target) return;
    triggerLaunch(target);
  });

  const retry = () => {
    const target = targetMachineId();
    if (!target) return;
    attemptedMachineId.set(null);
    triggerLaunch(target);
  };

  return (
    <View class="flex-1">
      <If when={loadingFirst() || launching()}>
        <View testID="browser-tab-loading" class="flex-1 items-center justify-center gap-2.5 px-6">
          <Spinner size={16} />
          <Text class="text-[12px] text-muted-foreground">
            {launching()
              ? targetMachine()
                ? t("computerLive.switchingMachine", { name: deviceName(targetMachine()!) })
                : t("rightPanel.startingBrowser")
              : t("rightPanel.findingBrowsers")}
          </Text>
        </View>
      </If>
      <If when={!loadingFirst() && !launching() && !browser() && Boolean(launchError())}>
        <View testID="browser-tab-error" class="flex-1 items-center justify-center px-6 gap-2.5">
          <Text class="text-[13px] font-semibold text-foreground">{t("rightPanel.browserStartError")}</Text>
          <Text class="text-center text-[12px] text-muted-foreground">{launchError()}</Text>
          <MacButton testID="browser-tab-retry" label={t("rightPanel.retry")} onPress={retry} />
        </View>
      </If>
      <If when={!loadingFirst() && !launching() && !browser() && !launchError()}>
        <View testID="browser-tab-empty" class="flex-1">
          <EmptyState title={t("rightPanel.emptyBrowsersTitle")} detail={t("rightPanel.emptyBrowsersDetail")} />
        </View>
      </If>
      <Each of={browser() ? [browser()!.id] : []} key={(id) => id}>
        {(id) => (
          <ComputerLive
            computerId={id()}
            active={props.active}
            machines={availableMachines()}
            activeMachineId={targetMachineId()}
            onSelectMachine={selectMachine}
          />
        )}
      </Each>
    </View>
  );
}
