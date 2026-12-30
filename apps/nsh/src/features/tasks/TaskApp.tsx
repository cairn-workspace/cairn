import { cleanup, effect, Image, type JSX, linkedSignal, openUrl, signal, Text, untracked, colorScheme, View, type WebViewRef } from "nsh";
import { Button } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { isTaskAppLive, type TaskApp, type TaskAppStep } from "../../../../../packages/shared/src/protocol/task-app";
import { fetchTodoAppOutput } from "../../api/cairn-client";
import { t } from "../../i18n";
import { PROJECT_COLOR_VALUES, projectColorValue } from "../../lib/project-colors";
import { appUrl, taskAppColor, taskAppLetter, taskAppLine, taskAppReason, taskAppTitle } from "../../lib/task-app";
import { actOnApp, annotating, appNoteId, bootstrapData, fixApp, hostConfig, openTaskApp, runsHere, showToast, taskAppOf, tryApp } from "../../store/app-store";
import { errorText } from "../../store/app-store/state";
import { CopyButton } from "../../ui/copy-button";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { AppScroll } from "../../ui/app-scroll";
import { CARD_ROW } from "../../ui/notice-card";
import { MacButton } from "../../ui/primitives";
import { FILL } from "../../ui/surface-tokens";
import { AnnotatedPage } from "../preview/AnnotatedPage";

const CARD_WIDTH = 361;
const OUTPUT_EVERY_MS = 2_000;
const STEPS: readonly TaskAppStep[] = ["setup", "start", "open"];

const elsewhere = (app: TaskApp): string | null =>
  runsHere(app) ? null : (bootstrapData()?.machines.find((machine) => machine.id === app.machineId)?.name ?? t("taskApp.anotherComputer"));

function Tile(props: { app: TaskApp; size: number }) {
  const unreadable = signal<string | null>(null);
  const icon = () => (props.app.icon && props.app.icon !== unreadable() ? props.app.icon : null);
  const letterBg = () => projectColorValue(taskAppColor(props.app.name), colorScheme() === "dark") ?? PROJECT_COLOR_VALUES.gray.light;
  const shape = () => ({ width: props.size, height: props.size, borderRadius: Math.round(props.size * 0.26), borderCurve: "continuous" as const });
  return (
    <If
      when={icon()}
      else={
        <View testID="task-app-letter" class="shrink-0 items-center justify-center" style={{ ...shape(), backgroundColor: letterBg() }}>
          <Text class="font-semibold text-white" style={{ fontSize: Math.round(props.size * 0.5) }}>{taskAppLetter(props.app.name)}</Text>
        </View>
      }
    >
      {(src) => (
        <View testID="task-app-icon" class="shrink-0 overflow-hidden border-[0.5px] border-hairline bg-card" style={shape()}>
          <Image src={src()} onError={() => unreadable.set(src())} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
        </View>
      )}
    </If>
  );
}

export function TaskAppCard(props: { todoId: string; width?: number }) {
  return (
    <If when={taskAppOf(props.todoId)}>
      {(app) => {
        const usable = () => app().status !== "gone" && runsHere(app());
        const button = () => {
          if (!usable()) return null;
          switch (app().status) {
            case "ready":
              return { label: t("taskApp.try"), run: () => void tryApp(props.todoId) };
            case "running":
              return { label: t("taskApp.stop"), run: () => void actOnApp(props.todoId, "stop") };
            case "stopped":
              return { label: t("taskApp.restart"), run: () => void tryApp(props.todoId) };
            case "failed":
              return { label: t("taskApp.retry"), run: () => void tryApp(props.todoId) };
            default:
              return null;
          }
        };
        const open = () => (app().status === "ready" ? void tryApp(props.todoId) : openTaskApp(props.todoId));
        return (
          <View testID={`task-app-${props.todoId}`} style={{ ...CARD_ROW.shape, width: props.width ?? CARD_WIDTH }} class={`relative max-w-full ${CARD_ROW.fill}`}>
            <Button
              testID={`task-app-open-${props.todoId}`}
              accessibilityLabel={`${app().name}，${taskAppLine(app(), elsewhere(app()))}`}
              disabled={!usable()}
              onPress={open}
              style={{ ...CARD_ROW.shape, paddingRight: button() ? 92 : 12 }}
              class={`h-[55px] w-full flex-row items-center gap-2.5 pl-2.5 ${CARD_ROW.rim} ${usable() ? `${FILL.idle} active:bg-foreground/[0.14]` : ""}`}
            >
              <Tile app={app()} size={34} />
              <View class="min-w-0 flex-1">
                <Text class={CARD_ROW.title} style={{ numberOfLines: 1 }}>{app().name}</Text>
                <Text testID={`task-app-line-${props.todoId}`} class={CARD_ROW.detail} style={{ numberOfLines: 1 }}>{taskAppLine(app(), elsewhere(app()))}</Text>
              </View>
              <If when={usable() && (app().status === "starting" || app().status === "fixing")}>
                <Spinner size={14} />
              </If>
            </Button>
            <If when={button()}>
              {(action) => (
                <View style={{ position: "absolute", right: 10, top: 0, bottom: 0, pointerEvents: "box-none" }} class="justify-center">
                  <MacButton testID={`task-app-act-${props.todoId}`} variant={app().status === "ready" ? "primary" : "default"} label={action().label} onPress={action().run} />
                </View>
              )}
            </If>
          </View>
        );
      }}
    </If>
  );
}

export function TaskAppCards(props: { todoIds: readonly string[] }) {
  const shown = () => props.todoIds.filter((id) => taskAppOf(id) !== null);
  return (
    <If when={shown().length > 0}>
      <View class="gap-1.5">
        <Each of={shown()} key={(id) => id}>
          {(id) => <TaskAppCard todoId={id()} />}
        </Each>
      </View>
    </If>
  );
}

const pages = signal<Record<string, WebViewRef>>({});
const outputShown = signal<string | null>(null);

export function appMenu(todoId: string): MenuItem[] {
  const app = taskAppOf(todoId);
  const port = app?.port;
  return [
    { label: t("taskApp.reload"), symbol: "arrow.clockwise", disabled: port === undefined, onSelect: () => pages()[todoId]?.reload() },
    {
      label: t("taskApp.inBrowser"),
      symbol: "safari",
      disabled: port === undefined,
      onSelect: () => {
        if (port !== undefined) void openUrl(appUrl(port)).catch(() => showToast(t("liveBlocks.openLinkFailed")));
      },
    },
    { label: t("taskApp.showOutput"), symbol: "text.alignleft", checked: outputShown() === todoId, onSelect: () => outputShown.set(outputShown() === todoId ? null : todoId) },
    { type: "separator" },
    { label: t("taskApp.stop"), symbol: "stop.circle", onSelect: () => void actOnApp(todoId, "stop") },
  ];
}

function OutputLines(props: { lines: readonly string[] }) {
  return (
    <View selectable>
      <Text class="font-mono text-[12px] leading-[18px] text-muted-foreground">{props.lines.join("\n")}</Text>
    </View>
  );
}

function OutputDrawer(props: { todoId: string }) {
  const lines = linkedSignal<readonly string[] | null>(() => {
    void props.todoId;
    return null;
  });
  const outputAction = useFallibleAction<"load">({ resetOn: () => props.todoId });
  let activeId = props.todoId;
  const read = async () => {
    const id = props.todoId;
    const host = untracked(hostConfig);
    if (!host || untracked(outputAction.pending)) return;
    await outputAction.run(
      async () => {
        const next = await fetchTodoAppOutput(host, id);
        if (activeId === id) lines.set(next);
        return { ok: true };
      },
      { key: "load", formatError: (err) => errorText(err), fallbackError: t("taskApp.failed") },
    );
  };
  effect(() => {
    activeId = props.todoId;
    untracked(() => {
      void read();
    });
    const timer = setInterval(() => void read(), OUTPUT_EVERY_MS);
    cleanup(() => {
      activeId = "";
      clearInterval(timer);
    });
  });
  return (
    <View testID="task-app-output" class="h-[190px] border-t-[0.5px] border-border bg-panel">
      <View class="h-9 flex-row items-center gap-1 pl-3.5 pr-1.5">
        <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground">{t("taskApp.output")}</Text>
        <If when={outputAction.pending() && lines() === null}>
          <Spinner size={12} />
        </If>
        <CopyButton text={() => (lines() ?? []).join("\n")} label={t("taskApp.copyOutput")} copiedLabel={t("liveBlocks.copied")} />
        <Button
          testID="task-app-output-close"
          accessibilityLabel={t("taskApp.hideOutput")}
          onPress={() => outputShown.set(null)}
          class={`h-6 w-6 items-center justify-center rounded-md ${FILL.idle}`}
        >
          <Icon name="close" size={16} tone="muted" />
        </Button>
      </View>
      <AppScroll class="flex-1" contentClass="px-3.5 pb-3">
        <InlineErrorSlot
          testID="task-app-output-error"
          compact
          class="mb-2"
          message={outputAction.error()}
          onRetry={() => void read()}
          onDismiss={() => outputAction.clearError()}
        />
        <If when={lines()?.length} else={<Text class="text-[12px] text-muted-foreground">{lines() ? t("taskApp.noOutput") : ""}</Text>}>
          <OutputLines lines={lines() ?? []} />
        </If>
      </AppScroll>
    </View>
  );
}

function StepRow(props: { step: TaskAppStep; at: number; index: number }) {
  const done = () => props.index < props.at;
  const now = () => props.index === props.at;
  return (
    <View class="flex-row items-center gap-2">
      <View class="h-4 w-4 items-center justify-center">
        <If when={now()}>
          <Spinner size={13} />
        </If>
        <If when={done()}>
          <Icon name="check" size={16} tone="muted" />
        </If>
        <If when={!now() && !done()}>
          <View class="h-[5px] w-[5px] rounded-full bg-foreground/20" />
        </If>
      </View>
      <Text class={`text-[13px] ${now() ? "text-foreground" : "text-muted-foreground"}`}>{t(`taskApp.step.${props.step}`)}</Text>
    </View>
  );
}

function Centered(props: { app: TaskApp; detail?: string; children?: JSX.Element }) {
  return (
    <AppScroll class="flex-1" contentClass="grow items-center justify-center px-7 pb-16 pt-6">
      <View style={{ opacity: isTaskAppLive(props.app.status) ? 1 : 0.6 }}>
        <Tile app={props.app} size={52} />
      </View>
      <Text testID="task-app-title" class="pt-4 text-center text-[15px] font-semibold text-foreground">{taskAppTitle(props.app)}</Text>
      <If when={props.detail}>
        <Text class="pt-1 text-center text-[13px] text-muted-foreground">{props.detail}</Text>
      </If>
      {props.children}
    </AppScroll>
  );
}

function Running(props: { todoId: string; port: number; active?: boolean }) {
  const loaded = signal(false);
  const id = props.todoId;
  cleanup(() => {
    pages.update(({ [id]: _gone, ...rest }) => rest);
    if (annotating() === appNoteId(id)) annotating.set(null);
  });
  return (
    <View class="flex-1">
      <View class="flex-1">
        <AnnotatedPage
          testID="task-app-page"
          attachmentId={appNoteId(props.todoId)}
          url={appUrl(props.port)}
          active={props.active}
          onPage={(page) => pages.update((all) => ({ ...all, [id]: page }))}
          onLoad={() => loaded.set(true)}
        />
        <If when={!loaded()}>
          <View class="absolute inset-0 items-center justify-center bg-panel">
            <Spinner size={18} />
          </View>
        </If>
      </View>
      <If when={outputShown() === props.todoId}>
        <OutputDrawer todoId={props.todoId} />
      </If>
    </View>
  );
}

export function TaskAppTab(props: { todoId: string; active?: boolean }) {
  const busy = signal(false);
  const run = (work: () => Promise<unknown>) => {
    if (busy()) return;
    busy.set(true);
    void work().finally(() => busy.set(false));
  };
  const start = () => run(() => actOnApp(props.todoId, "start"));
  const app = () => taskAppOf(props.todoId);
  const running = () => {
    const now = app();
    return now?.status === "running" && now.port !== undefined && runsHere(now) ? { port: now.port, key: `${now.startedAt}` } : null;
  };
  const still = () => (running() ? null : app());
  return (
    <View testID="task-app-tab" class="flex-1">
      <Each of={running() ? [running()!] : []} key={(now) => now.key}>
        {(now) => <Running todoId={props.todoId} port={now().port} active={props.active} />}
      </Each>
      <If when={still()}>
        {(now) => {
          const away = () => elsewhere(now());
          const is = (status: TaskApp["status"]) => now().status === status && away() === null;
          return (
            <>
              <If when={away() !== null || is("gone")}>
                <Centered app={now()} detail={taskAppLine(now(), away())} />
              </If>
              <If when={is("starting")}>
                <Centered app={now()}>
                  <View class="gap-2 pt-4">
                    <Each of={STEPS.filter((step) => step !== "setup" || now().setup !== undefined)} key={(step) => step}>
                      {(step, index) => (
                        <StepRow
                          step={step()}
                          index={index()}
                          at={STEPS.filter((one) => one !== "setup" || now().setup !== undefined).indexOf(now().step ?? "start")}
                        />
                      )}
                    </Each>
                  </View>
                </Centered>
              </If>
              <If when={is("ready") || is("stopped")}>
                <Centered app={now()}>
                  <View class="pt-4">
                    <MacButton testID="task-app-start" variant="primary" busy={busy()} label={t(is("ready") ? "taskApp.try" : "taskApp.restart")} onPress={start} />
                  </View>
                </Centered>
              </If>
              <If when={is("failed") || is("fixing")}>
                <Centered app={now()} detail={now().failure ? taskAppReason(now().failure!) : undefined}>
                  <If when={now().failure?.output.length}>
                    <View testID="task-app-failure" class={`mt-4 w-full max-w-[460px] rounded-[10px] px-3 py-2.5 ${CARD_ROW.fill}`}>
                      <OutputLines lines={now().failure!.output.slice(-8)} />
                    </View>
                  </If>
                  <View class="h-11 flex-row items-end gap-2">
                    <If when={is("failed")} else={<Spinner size={16} />}>
                      <MacButton testID="task-app-fix" variant="primary" busy={busy()} label={t("taskApp.fix")} onPress={() => run(() => fixApp(props.todoId))} />
                      <MacButton testID="task-app-retry" disabled={busy()} label={t("taskApp.retry")} onPress={start} />
                    </If>
                  </View>
                </Centered>
              </If>
            </>
          );
        }}
      </If>
    </View>
  );
}
