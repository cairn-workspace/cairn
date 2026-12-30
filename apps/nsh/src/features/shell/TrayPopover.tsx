import { computed, type JSX, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { displays } from "nsh/desktop";
import { t } from "../../i18n";
import { keepAwakeEnabled, toggleKeepAwake } from "../../lib/keep-awake";
import { buildTrayStatus, type TrayStatusTone } from "../../lib/tray-status";
import {
  bootstrapData,
  closeTrayPopover,
  localRunnerManaged,
  localRunnerStarting,
  localRunnerState,
  modelCatalog,
  openSettings,
  runnerStateLabel,
  selectedMachineId,
  selfMachineId,
  SERVER_HOST_ID,
  toggleLocalRunner,
  toggleMachineAcceptDispatch,
  togglingLocalRunner,
  togglingMachineDispatch,
  trayPopoverAnchor,
  trayPopoverOpen,
} from "../../store/app-store";
import { computeTrayPopoverOrigin, FloatingSurface, FloatingWindow } from "../../ui/floating-primitives";
import { EmptyLine } from "../../ui/feedback";
import { MachineMark, SfSymbol, SourceMark } from "../../ui/icons";
import { LocalBadge, StatusDot } from "../../ui/primitives";
import { accountDisplayHosts } from "../settings/AccountParts";
import { FILL } from "../../ui/surface-tokens";
import { AppScroll } from "../../ui/app-scroll";

const TRAY_CORNER = 24;
const POPOVER_WIDTH = 348;

function toneColorClass(tone: TrayStatusTone): string {
  switch (tone) {
    case "waiting":
      return "text-status-waiting";
    case "error":
      return "text-status-error";
    case "running":
    case "neutral":
      return "text-muted-foreground";
  }
}

function SectionHeading(props: { label: string; meta: string }) {
  return (
    <View class="flex-row items-center justify-between px-3 pt-2.5 pb-1">
      <Text class="text-[11px] font-medium text-muted-foreground">{props.label}</Text>
      <Text class="text-[11px] text-muted-foreground">{props.meta}</Text>
    </View>
  );
}

function TrayRow(props: { testID: string; mark: JSX.Element; title: string; detail?: string; own?: boolean; tone: TrayStatusTone; status: string; dot?: boolean; dotTestID?: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`mx-1.5 min-h-8 flex-row items-center gap-2 rounded-[9px] px-2 active:bg-foreground/[0.14] ${props.detail ? "py-1.5" : ""} ${FILL.idle}`}
    >
      <View class="w-4 items-center">{props.mark}</View>
      <View class="min-w-0 flex-1">
        <View class="flex-row items-center gap-1.5">
          <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
            {props.title}
          </Text>
          <If when={props.own}>
            <LocalBadge />
          </If>
        </View>
        <If when={props.detail}>
          <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.detail}
          </Text>
        </If>
      </View>
      <View class="shrink-0 flex-row items-center gap-1.5">
        <If when={props.dot !== false}>
          <StatusDot testID={props.dotTestID} tone={props.tone} size={6} />
        </If>
        <Text class={`text-[12px] ${toneColorClass(props.tone)}`} style={{ numberOfLines: 1 }}>
          {props.status}
        </Text>
      </View>
    </Button>
  );
}

function TraySection(props: { testID: string; label: string; meta: string; last?: boolean; empty?: string; children?: JSX.Element }) {
  return (
    <View testID={props.testID} class={`pb-1.5 ${props.last ? "" : "border-b-[0.5px] border-hairline/70"}`}>
      <SectionHeading label={props.label} meta={props.meta} />
      <If when={props.empty}>
        <Text class="px-3 py-1.5 text-[12px] text-muted-foreground">{props.empty}</Text>
      </If>
      {props.children}
    </View>
  );
}

export function TrayPopover(props: { onShowMain?: () => void }) {
  const status = computed(() => {
    const boot = bootstrapData();
    return buildTrayStatus({
      catalog: modelCatalog(),
      machines: boot?.machines ?? [],
      hosts: accountDisplayHosts(),
      selfMachineId: selfMachineId(),
      defaultMachineId: selectedMachineId(),
      serverHostId: SERVER_HOST_ID,
    });
  });

  const position = () => {
    const anchor = trayPopoverAnchor();
    const list = displays();
    const target =
      (anchor
        ? list.find(
            (d) =>
              anchor.origin.x >= d.bounds.origin.x &&
              anchor.origin.x < d.bounds.origin.x + d.bounds.size.width &&
              anchor.origin.y >= d.bounds.origin.y &&
              anchor.origin.y < d.bounds.origin.y + d.bounds.size.height,
          )
        : undefined) ?? list[0];
    return computeTrayPopoverOrigin(anchor, { width: POPOVER_WIDTH, height: 560 }, target?.visibleBounds ?? null);
  };

  const openTarget = (section: "models" | "machines") => {
    closeTrayPopover();
    props.onShowMain?.();
    openSettings(section);
  };

  const self = () => status().selfMachine;
  const runnerOnline = () => Boolean(self()?.online);
  const runnerAccepting = () => Boolean(self()?.online && self()?.acceptsAutoDispatch !== false);
  const runnerSubtitle = () => {
    const m = self();
    if (!m) {
      if (localRunnerStarting()) return t("tray.connecting");
      const r = localRunnerState();
      if (r === "on" || r === "served") return t("tray.accepting");
      return t("tray.disconnected");
    }
    if (!m.online) return m.starting || localRunnerStarting() ? t("tray.connecting") : t("tray.offline");
    return m.acceptsAutoDispatch === false ? t("tray.paused") : t("tray.accepting");
  };

  const localRunnerTone = (): TrayStatusTone => {
    const state = localRunnerState();
    if (state === "on" || state === "served") return "running";
    if (state === "starting") return "waiting";
    if (state === "failed") return "error";
    return "neutral";
  };

  const hasSelfMachine = () => status().machines.some((m) => m.isSelf);

  const machinesMeta = () => {
    const total = status().machines.length;
    const online = status().onlineMachineCount;
    if (total > 0) return online === total ? t("tray.onlineCount", { online }) : t("tray.onlineRatio", { online, total });
    if (localRunnerManaged()) {
      const r = localRunnerState();
      if (r === "starting") return t("tray.connecting");
      return r === "on" || r === "served" ? t("tray.oneOnline") : t("tray.zeroOnline");
    }
    return t("tray.zeroCount");
  };

  return (
    <FloatingWindow
      id="tray-popover"
      corner={TRAY_CORNER}
      open={trayPopoverOpen()}
      width={POPOVER_WIDTH}
      defaultPosition={position()}
      closeOnBlur
      onOpenChange={(e) => {
        if (!e.open) closeTrayPopover();
      }}
      onEscape={closeTrayPopover}
    >
      <FloatingSurface
        preset="popover"
        testID="tray-popover"
        width={POPOVER_WIDTH}
        style={{ borderRadius: TRAY_CORNER }}
        class="p-3.5 gap-3"
      >
        <View
          testID="tray-status-card"
          class="overflow-hidden rounded-[18px] border-[0.5px] border-hairline/70 bg-foreground/[0.045]"
          style={{ borderCurve: "continuous" }}
        >
          <AppScroll fadeEdges style={{ maxHeight: 520 }}>
            <TraySection
              testID="tray-section-machines"
              label={t("tray.runners")}
              meta={machinesMeta()}
              empty={status().machines.length === 0 && !localRunnerManaged() ? t("tray.noRunners") : undefined}
            >
              <If when={localRunnerManaged() && !hasSelfMachine()}>
                <TrayRow
                  testID="tray-local-runner-row"
                  mark={<SfSymbol name="desktopcomputer" size={14} fallback="monitor" />}
                  title={t("tray.localRunner")}
                  detail={togglingLocalRunner() ? t("tray.toggling") : t("tray.toggleHint")}
                  own
                  tone={localRunnerTone()}
                  status={runnerStateLabel(localRunnerState())}
                  onPress={() => void toggleLocalRunner()}
                />
              </If>
              <Each of={status().machines} key={(m) => m.id}>
                {(m) => (
                  <TrayRow
                    testID={m().isSelf && localRunnerManaged() ? "tray-local-runner-row" : `tray-machine-${m().id}`}
                    mark={<MachineMark machine={m().machine} size={16} />}
                    title={m().name}
                    detail={m().isSelf && localRunnerManaged() ? (togglingLocalRunner() ? t("tray.toggling") : t("tray.toggleHint")) : undefined}
                    own={m().isSelf}
                    tone={m().isSelf && localRunnerManaged() ? localRunnerTone() : m().tone}
                    status={m().isSelf && localRunnerManaged() ? runnerStateLabel(localRunnerState()) : m().statusText}
                    onPress={() => (m().isSelf && localRunnerManaged() ? void toggleLocalRunner() : openTarget("machines"))}
                  />
                )}
              </Each>
            </TraySection>
            <TraySection
              testID="tray-section-accounts"
              label={t("tray.accounts")}
              meta={status().accounts.length === 0 ? t("tray.noAccounts") : `${status().accounts.length}`}
              last={status().providers.length === 0}
              empty={undefined}
            >
              <Each of={status().accounts} key={(a) => a.key}>
                {(a) => (
                  <TrayRow
                    testID={`tray-account-${a().key}`}
                    mark={<SourceMark provider={a().vendor} size={15} />}
                    title={a().title}
                    detail={a().hostLabel}
                    tone={a().tone}
                    status={a().statusText}
                    onPress={() => openTarget("models")}
                  />
                )}
              </Each>
            </TraySection>
            <If when={status().providers.length > 0}>
              <TraySection testID="tray-section-providers" label={t("tray.providers")} meta={`${status().providers.length}`} last>
                <Each of={status().providers} key={(p) => p.key}>
                  {(p) => (
                    <TrayRow
                      testID={`tray-provider-${p().key}`}
                      mark={<SourceMark provider={p().key} size={15} />}
                      title={p().label}
                      tone={p().tone}
                      status={p().statusText}
                      dot={p().tone !== "running"}
                      dotTestID={`tray-provider-dot-${p().key}`}
                      onPress={() => openTarget("models")}
                    />
                  )}
                </Each>
              </TraySection>
            </If>
          </AppScroll>
        </View>

        <View testID="tray-bottom-bar" class="h-[54px] flex-row items-center gap-2.5">
          <Button
            testID="tray-runner-btn"
            accessibilityLabel={t("tray.toggleDispatch")}
            disabled={!self() || !runnerOnline() || togglingMachineDispatch()}
            onPress={() => {
              const target = self();
              if (target) void toggleMachineAcceptDispatch(target.id);
            }}
            class={`flex-1 h-[54px] flex-row items-center gap-2.5 rounded-full border-[0.5px] border-foreground/[0.09] pl-2.5 pr-4 ${
              runnerOnline() ? "bg-foreground/[0.045] hover:bg-foreground/[0.085]" : "bg-foreground/[0.03] opacity-60"
            }`}
          >
            <View
              class={`h-9 w-9 shrink-0 items-center justify-center rounded-full ${
                runnerAccepting() ? "bg-foreground" : "bg-foreground/[0.1]"
              }`}
            >
              <SfSymbol
                name="desktopcomputer"
                size={20}
                inverted={runnerAccepting()}
                fallback="monitor"
                color={runnerAccepting() ? token("background") : token("foreground")}
              />
            </View>
            <View class="min-w-0 flex-1">
              <Text class="text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                Runner
              </Text>
              <Text
                testID="tray-runner-status"
                class="text-[12px] text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {runnerSubtitle()}
              </Text>
            </View>
          </Button>

          <Button
            testID="tray-awake-btn"
            accessibilityLabel={keepAwakeEnabled() ? t("tray.disableAwake") : t("tray.enableAwake")}
            onPress={toggleKeepAwake}
            class="h-[54px] w-[54px] shrink-0 items-center justify-center rounded-full border-[0.5px] border-foreground/[0.09] bg-foreground/[0.045] hover:bg-foreground/[0.085]"
          >
            <View
              class={`h-9 w-9 items-center justify-center rounded-full ${
                keepAwakeEnabled() ? "bg-foreground" : "bg-foreground/[0.08]"
              }`}
            >
              <SfSymbol
                name="cup.and.saucer.fill"
                size={20}
                inverted={keepAwakeEnabled()}
                fallback="coffee"
                color={keepAwakeEnabled() ? token("background") : token("foreground")}
              />
            </View>
          </Button>

          <Button
            testID="tray-settings-btn"
            accessibilityLabel={t("tray.openSettings")}
            onPress={() => {
              closeTrayPopover();
              openSettings();
            }}
            class="h-[54px] w-[54px] shrink-0 items-center justify-center rounded-full border-[0.5px] border-foreground/[0.09] bg-foreground/[0.045] hover:bg-foreground/[0.085]"
          >
            <SfSymbol name="gearshape.fill" size={22} fallback="settings" />
          </Button>
        </View>
      </FloatingSurface>
    </FloatingWindow>
  );
}
