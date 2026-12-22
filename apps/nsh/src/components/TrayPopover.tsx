import { computed, Scroll, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { displays } from "nsh/desktop";
import { keepAwakeEnabled, toggleKeepAwake } from "../lib/keep-awake";
import { buildTrayStatus, type TrayStatusTone } from "../lib/tray-status";
import {
  bootstrapData,
  closeTrayPopover,
  modelCatalog,
  openSettings,
  selectedMachineId,
  selfMachineId,
  SERVER_HOST_ID,
  toggleMachineAcceptDispatch,
  togglingMachineDispatch,
  trayPopoverAnchor,
  trayPopoverOpen,
} from "../store/app-store";
import { computeTrayPopoverOrigin, FloatingSurface, FloatingWindow } from "../ui/floating-primitives";
import { EmptyLine } from "../ui/feedback";
import { MachineMark, SfSymbol, SourceMark } from "../ui/icons";
import { StatusDot } from "../ui/primitives";
import { accountHosts } from "./AccountParts";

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

export function TrayPopover(props: { onShowMain?: () => void }) {
  const status = computed(() => {
    const boot = bootstrapData();
    return buildTrayStatus({
      catalog: modelCatalog(),
      machines: boot?.machines ?? [],
      hosts: accountHosts(),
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
    if (!m) return "未连接";
    if (!m.online) return m.starting ? "启动中" : "离线";
    return m.acceptsAutoDispatch === false ? "已暂停" : "接单中";
  };

  return (
    <FloatingWindow
      id="tray-popover"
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
        style={{ borderRadius: 24 }}
        class="p-3.5 gap-3"
      >
        <View
          testID="tray-status-card"
          class="overflow-hidden rounded-[18px] border-[0.5px] border-hairline/70 bg-foreground/[0.045]"
          style={{ borderCurve: "continuous" }}
        >
          <Scroll style={{ maxHeight: 520 }}>
            <View testID="tray-section-machines" class="pb-1.5 border-b-[0.5px] border-hairline/70">
              <SectionHeading
                label="执行机"
                meta={`${status().onlineMachineCount}/${status().machines.length} 在线`}
              />
              <If
                when={status().machines.length > 0}
                else={
                  <EmptyLine testID="tray-empty-machines" text="暂无已连接执行机" class="px-3" />
                }
              >
                <Each of={status().machines} key={(m) => m.id}>
                  {(m) => (
                    <Button
                      testID={`tray-machine-${m().id}`}
                      onPress={() => openTarget("machines")}
                      style={{ borderCurve: "continuous" }}
                      class="mx-1.5 flex-row items-center gap-2 rounded-[9px] px-2 py-1.5 hover:bg-foreground/[0.06] active:bg-foreground/[0.11]"
                    >
                      <MachineMark machine={m().machine} size={16} />
                      <View class="flex-1 min-w-0">
                        <View class="flex-row items-center gap-1.5">
                          <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                            {m().name}
                          </Text>
                          <If when={m().isSelf}>
                            <Text class="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1 py-[1px] text-[10px] text-muted-foreground">
                              本机
                            </Text>
                          </If>
                        </View>
                        <If when={Boolean(m().specText)}>
                          <Text class="text-[10.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {m().specText}
                          </Text>
                        </If>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1.5">
                        <StatusDot tone={m().tone} size={6} />
                        <Text
                          class={`text-[11.5px] ${toneColorClass(m().tone)}`}
                          style={{ numberOfLines: 1 }}
                        >
                          {m().statusText}
                        </Text>
                      </View>
                    </Button>
                  )}
                </Each>
              </If>
            </View>

            <View
              testID="tray-section-accounts"
              class={`pb-2 ${status().providers.length > 0 ? "border-b-[0.5px] border-hairline/70" : ""}`}
            >
              <SectionHeading label="订阅账号" meta={`${status().accounts.length}`} />
              <If
                when={status().accounts.length > 0}
                else={
                  <EmptyLine testID="tray-empty-accounts" text="暂无已登录账号" class="px-3" />
                }
              >
                <Each of={status().accounts} key={(a) => a.key}>
                  {(a) => (
                    <Button
                      testID={`tray-account-${a().key}`}
                      onPress={() => openTarget("models")}
                      style={{ borderCurve: "continuous" }}
                      class="mx-1.5 flex-row items-center gap-2 rounded-[9px] px-2 py-1.5 hover:bg-foreground/[0.06] active:bg-foreground/[0.11]"
                    >
                      <SourceMark provider={a().vendor} size={14} />
                      <View class="flex-1 min-w-0">
                        <Text class="text-[12.5px] text-foreground" style={{ numberOfLines: 1 }}>
                          {a().title}
                        </Text>
                        <Text class="text-[10.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {a().hostLabel}
                        </Text>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1.5">
                        <StatusDot tone={a().tone} size={6} />
                        <Text
                          class={`text-[11.5px] ${toneColorClass(a().tone)}`}
                          style={{ numberOfLines: 1 }}
                        >
                          {a().statusText}
                        </Text>
                      </View>
                    </Button>
                  )}
                </Each>
              </If>
            </View>

            <If when={status().providers.length > 0}>
              <View testID="tray-section-providers" class="pb-1.5">
                <SectionHeading label="API 服务商" meta={`${status().providers.length}`} />
                <Each of={status().providers} key={(p) => p.key}>
                  {(p) => (
                    <Button
                      testID={`tray-provider-${p().key}`}
                      onPress={() => openTarget("models")}
                      style={{ borderCurve: "continuous" }}
                      class="mx-1.5 h-8 flex-row items-center gap-2 rounded-[9px] px-2 hover:bg-foreground/[0.06] active:bg-foreground/[0.11]"
                    >
                      <SourceMark provider={p().key} size={15} />
                      <Text class="flex-1 min-w-0 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                        {p().label}
                      </Text>
                      <View class="shrink-0 flex-row items-center gap-1.5">
                        <If when={p().tone !== "running"}>
                          <StatusDot testID={`tray-provider-dot-${p().key}`} tone={p().tone} size={6} />
                        </If>
                        <Text
                          class={`text-[11.5px] ${toneColorClass(p().tone)}`}
                          style={{ numberOfLines: 1 }}
                        >
                          {p().statusText}
                        </Text>
                      </View>
                    </Button>
                  )}
                </Each>
              </View>
            </If>
          </Scroll>
        </View>

        <View testID="tray-bottom-bar" class="h-[54px] flex-row items-center gap-2.5">
          <Button
            testID="tray-runner-btn"
            accessibilityLabel="切换本机接单状态"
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
                class="text-[11.5px] text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {runnerSubtitle()}
              </Text>
            </View>
          </Button>

          <Button
            testID="tray-awake-btn"
            accessibilityLabel={keepAwakeEnabled() ? "关闭防休眠" : "开启防休眠"}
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
            accessibilityLabel="打开设置"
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
