import { isPhone } from "../../lib/phone";
import { writeFile } from "fs/promises";
import { cleanup, Clipboard, effect, type JSX, linkedSignal, Scroll, signal, Text, View, WebView, type WebViewRef } from "nsh";
import { Button } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { t } from "../../i18n";
import { formatCompactTokens, providerName } from "../../lib/format";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { TABULAR_STYLE, TYPE } from "../../ui/typography-tokens";
import {
  outsideToolLabel,
  filterDaysByRange,
  formatUsageCostSummary,
  localDay,
  type UsageBar,
  usageBars,
  type UsageGrid,
  type UsageRange,
  usageGrid,
  usageSummary,
} from "../../lib/usage-model";
import {
  buildShareCardPayload,
  buildUsageShareCardHtml,
  dataUrlToPngBytes,
  parseShareCardPngMessage,
} from "../../lib/usage-share-card";
import {
  bootstrapData,
  conversationUsage,
  dailyUsage,
  dailyUsageError,
  dailyUsageLoading,
  loadDailyUsage,
  settingsSection,
  showToast,
} from "../../store/app-store";
import { EngineMark, Icon, MachineMark, ModelMark, SourceMark } from "../../ui/icons";
import { Skeleton, SkeletonRows } from "../../ui/loading";
import { MacButton, NativePopover, SegmentedControl } from "../../ui/primitives";
import { RefreshButton } from "../../ui/refresh-button";
import { EmptyState } from "../../ui/search-field";
import { FILL, HEATMAP_BG_CLASSES } from "../../ui/surface-tokens";
import { AppScroll } from "../../ui/app-scroll";

const CELL = 9.5;
const CELL_GAP = 2;
const CHART_HEIGHT = 128;
const ROWS_SHOWN = 8;

type SourceId = "coordinator" | "tasks" | "outside";
type Breakdown = "models" | "projects" | "providers" | "machines" | "kinds" | "conversations" | "tools";

const SOURCES: readonly { id: SourceId; label: string; fill: string }[] = [
  { id: "coordinator", get label() { return t("usage.kind.coordinator"); }, fill: "bg-heat-4" },
  { id: "tasks", get label() { return t("usage.kind.tasks"); }, fill: "bg-heat-3" },
  { id: "outside", get label() { return t("usage.kind.outside"); }, fill: "bg-heat-2" },
];

const RANGES: readonly { id: UsageRange; label: string; title: string; span: number }[] = [
  { id: "30d", get label() { return t("usage.range.30d.label"); }, get title() { return t("usage.range.30d.title"); }, span: 30 },
  { id: "90d", get label() { return t("usage.range.90d.label"); }, get title() { return t("usage.range.90d.title"); }, span: 90 },
  { id: "year", get label() { return t("usage.range.year.label"); }, get title() { return t("usage.range.year.title"); }, span: 365 },
];

function pctLabel(share: number): string {
  if (share <= 0) return "0%";
  if (share < 0.005) return "<1%";
  return `${Math.round(share * 100)}%`;
}

function dayLabel(date: string): string {
  const [, month, day] = date.split("-").map(Number);
  return t("usage.dayLabel", { month: month ?? 0, day: day ?? 0 });
}

function UsageBars(props: { bars: readonly UsageBar[]; hovered: string | null; onHover: (date: string | null) => void }) {
  const peak = () => Math.max(1, ...props.bars.map((b) => b.total));
  const marks = () => [props.bars[0], props.bars[Math.floor(props.bars.length / 2)], props.bars.at(-1)].flatMap((b) => (b ? [b.date] : []));
  return (
    <View testID="usage-bars" class="gap-1.5" onMouseLeave={() => props.onHover(null)}>
      <View class="flex-row" style={{ height: CHART_HEIGHT }}>
        <Each of={props.bars} key={(b) => b.date}>
          {(bar) => (
            <View
              accessibilityLabel={`${bar().date} ${formatCompactTokens(bar().total)}`}
              onMouseMove={() => props.hovered !== bar().date && props.onHover(bar().date)}
              class="h-full flex-1 justify-end"
              style={{ paddingHorizontal: props.bars.length > 45 ? 0.75 : 2, opacity: props.hovered && props.hovered !== bar().date ? 0.45 : 1 }}
            >
              <If when={bar().total === 0}>
                <View class="h-[2px] rounded-full bg-heat-0" />
              </If>
              <If when={bar().total > 0}>
                <View
                  class="gap-px overflow-hidden"
                  style={{ height: Math.max(3, Math.round((bar().total / peak()) * CHART_HEIGHT)), borderTopLeftRadius: 3, borderTopRightRadius: 3 }}
                >
                  <Each of={[...SOURCES].reverse()} key={(s) => s.id}>
                    {(source) => (
                      <If when={bar()[source().id] > 0}>
                        <View class={source().fill} style={{ flexGrow: bar()[source().id], flexBasis: 0 }} />
                      </If>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          )}
        </Each>
      </View>
      <View class="flex-row justify-between">
        <Each of={marks()} key={(d) => d}>
          {(date) => <Text class="text-[11px] text-muted-foreground">{dayLabel(date())}</Text>}
        </Each>
      </View>
    </View>
  );
}

function UsageHeatmap(props: { grid: UsageGrid; onHover: (date: string | null) => void }) {
  return (
    <Scroll horizontal contentClass="pb-0.5">
      <View testID="usage-heatmap-grid" class="flex-row gap-1.5" onMouseLeave={() => props.onHover(null)}>
        <View class="pt-[15px]" style={{ gap: CELL_GAP }}>
          <Each of={[t("usage.weekday.mon"), "", t("usage.weekday.wed"), "", t("usage.weekday.fri"), "", ""]} key={(l, i) => `${i}:${l}`}>
            {(label) => (
              <View
                class="items-end justify-center pr-0.5"
                style={{ height: CELL, width: 16 }}
              >
                <Text class="text-[11px] text-muted-foreground">{label()}</Text>
              </View>
            )}
          </Each>
        </View>
        <View class="gap-1">
          <View
            class="relative"
            style={{
              height: 14,
              width: props.grid.weeks.length * (CELL + CELL_GAP),
            }}
          >
            <Each of={props.grid.monthStarts} key={(_, i) => String(i)}>
              {(m, idx) => (
                <If when={m() !== null}>
                  <Text
                    class="text-[11px] text-muted-foreground"
                    style={{
                      position: "absolute",
                      left: idx() * (CELL + CELL_GAP),
                      top: 0,
                      width: 32,
                      numberOfLines: 1,
                    }}
                  >
                    {t("usage.monthLabel", { month: m() ?? 0 })}
                  </Text>
                </If>
              )}
            </Each>
          </View>
          <View class="flex-row" style={{ gap: CELL_GAP }}>
            <Each of={props.grid.weeks} key={(w, i) => w[0]?.date ?? String(i)}>
              {(week) => (
                <View style={{ gap: CELL_GAP }}>
                  <Each of={week()} key={(c) => c.date}>
                    {(c) => (
                      <Button
                        disabled={c().future}
                        accessibilityLabel={`${c().date} ${formatCompactTokens(c().total)}`}
                        onMouseEnter={() => {
                          if (!c().future) props.onHover(c().date);
                        }}
                        onMouseLeave={() => props.onHover(null)}
                        class={c().future ? "bg-transparent" : HEATMAP_BG_CLASSES[c().level]}
                        style={{
                          width: CELL,
                          height: CELL,
                          borderRadius: 2.5,
                        }}
                      />
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>
    </Scroll>
  );
}

function BreakdownRow(props: { label: string; note?: string; tokens: number; peak: number; mark?: JSX.Element }) {
  return (
    <View class={`relative h-9 flex-row items-center gap-2.5 rounded-[10px] px-2.5 ${FILL.idle}`}>
      {props.mark}
      <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
      <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.note ?? ""}
      </Text>
      <View class="h-1 w-24 overflow-hidden rounded-full bg-heat-0">
        <View class="h-1 rounded-full bg-heat-3" style={{ width: `${Math.max(3, Math.round((props.tokens / Math.max(1, props.peak)) * 100))}%` }} />
      </View>
      <Text class="w-16 text-right font-mono text-[13px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{formatCompactTokens(props.tokens)}</Text>
    </View>
  );
}

export function UsageSection() {
  const range = signal<UsageRange>("30d");
  const breakdown = signal<Breakdown>("models");
  const shareOpen = signal(false);
  const hovered = linkedSignal<string | null>(() => {
    shareOpen();
    settingsSection();
    return null;
  });
  cleanup(() => {
    hovered.set(null);
  });
  const shareTheme = signal<"dark" | "light">("dark");
  const hideProjects = signal(true);
  const initialShareHtml = signal("");
  const pngDataUrl = signal<string | null>(null);
  const shareAction = useFallibleAction<"copy" | "save">({ resetOn: () => shareOpen() });
  const lastShareOp = signal<"copy" | "save" | null>(null);
  let shareWebView: WebViewRef | undefined;

  const today = () => localDay();
  const cairnProjects = () => (bootstrapData()?.projects ?? []).map((p) => ({ id: p.id, name: p.name }));
  const rawDays = () => dailyUsage()?.days ?? [];
  const knownProjects = () => [...(dailyUsage()?.projects ?? []), ...cairnProjects()];
  const machineOf = (id: string) => (bootstrapData()?.machines ?? []).find((m) => m.id === id);
  const machineName = (id: string) =>
    machineOf(id)?.name ||
    (dailyUsage()?.machines ?? []).find((m) => m.id === id)?.name ||
    t("usage.removedComputer");
  const shownRange = () => RANGES.find((r) => r.id === range())!;
  const summary = () =>
    usageSummary(filterDaysByRange(rawDays(), today(), range()), { models: dailyUsage()?.models, projects: knownProjects(), today: today() });
  const firstLoad = () => dailyUsageLoading() && !dailyUsage() && !dailyUsageError();
  const hoveredBar = () => {
    const date = hovered();
    return date ? usageBars(rawDays(), date, 1)[0]! : null;
  };
  const headline = () => hoveredBar()?.total ?? summary().total;
  const sourceTokens = (id: SourceId) => hoveredBar()?.[id] ?? summary()[id];
  const costNote = () => {
    const info = formatUsageCostSummary(summary());
    if (hoveredBar() || !info.display) return "";
    return info.isPartial ? t("usage.costPartial", { cost: info.display }) : t("usage.costTotal", { cost: info.display });
  };
  const metrics = () => [
    { label: t("usage.stat.days"), value: String(summary().usedDays), unit: t("usage.stat.daysUnit") },
    { label: t("usage.stat.avgDaily"), value: formatCompactTokens(summary().usedDays > 0 ? Math.round(summary().total / summary().usedDays) : 0), unit: "" },
    { label: t("usage.stat.cacheHit"), value: pctLabel(summary().cacheHit ?? 0), unit: "" },
    { label: t("usage.stat.tasksRun"), value: String(summary().tasksRun), unit: t("usage.stat.tasksRunUnit") },
  ];
  const rows = (): { id: string; label: string; note?: string; tokens: number; mark?: () => JSX.Element }[] => {
    const s = summary();
    switch (breakdown()) {
      case "models":
        return s.models.map((m) => ({
          id: m.key, label: m.name, note: m.provider === "other" ? "" : providerName(m.provider), tokens: m.tokens,
          mark: () => <ModelMark provider={m.provider} modelId={m.key} size={15} />,
        }));
      case "projects":
        return s.projects.map((p) => ({ id: p.id, label: p.name, tokens: p.tokens, mark: () => <Icon name="folder" size={16} tone="muted" /> }));
      case "providers":
        return s.providers.map((p) => ({ id: p.provider, label: p.label, tokens: p.tokens, mark: () => <SourceMark provider={p.provider} size={15} /> }));
      case "machines":
        return s.machines.map((m) => ({ id: m.id, label: machineName(m.id), tokens: m.tokens, mark: () => <MachineMark machine={machineOf(m.id)} size={18} /> }));
      case "tools":
        return s.tools.map((tool) => ({ id: tool.id, label: outsideToolLabel(tool.id), tokens: tool.tokens, mark: () => <EngineMark runtime={tool.id} size={15} /> }));
      case "kinds":
        return [
          { id: "input", label: t("usage.token.input"), tokens: s.input },
          { id: "output", label: t("usage.token.output"), tokens: s.output },
          { id: "cache-read", label: t("usage.token.cacheRead"), tokens: s.cacheRead },
          {
            id: "cache-write",
            label: t("usage.token.cacheWrite"),
            tokens: s.cacheWrite,
            ...(s.cacheWrite5m > 0 || s.cacheWrite1h > 0
              ? { note: `5m ${formatCompactTokens(s.cacheWrite5m)} / 1h ${formatCompactTokens(s.cacheWrite1h)}` }
              : {}),
          },
          { id: "thinking", label: t("usage.token.thinking"), tokens: s.thinking },
        ].filter((k) => k.tokens > 0);
      case "conversations":
        return (conversationUsage()?.conversations ?? []).map((c) => ({
          id: c.id, label: c.title || t("usage.unnamedChat"), note: c.kind === "coordinator" ? t("usage.kind.coordinator") : t("usage.kind.tasks"), tokens: c.tokens,
          mark: () => <Icon name="message" size={16} tone="muted" />,
        }));
    }
  };
  const shownRows = () => rows().slice(0, ROWS_SHOWN);

  const sharePayload = () =>
    buildShareCardPayload(
      {
        days: rawDays(),
        models: dailyUsage()?.models,
        projects: knownProjects(),
      },
      today(),
      {
        theme: shareTheme(),
        hideProjectNames: hideProjects(),
        rangeLabel: t("usage.range.year.title"),
        userName: bootstrapData()?.user?.displayName ?? bootstrapData()?.user?.name ?? undefined,
      },
    );

  const pushShareUpdate = () => {
    if (!shareOpen() || !shareWebView) return;
    shareWebView.postMessage(
      JSON.stringify({
        type: "update-share-card",
        payload: sharePayload(),
      }),
    );
  };

  effect(() => {
    shareTheme();
    hideProjects();
    rawDays();
    if (shareOpen()) {
      pushShareUpdate();
    }
  });

  const openSharePopover = () => {
    if (shareOpen()) {
      shareOpen.set(false);
      return;
    }
    hovered.set(null);
    initialShareHtml.set(buildUsageShareCardHtml(sharePayload()));
    pngDataUrl.set(null);
    shareOpen.set(true);
  };

  const copySharePng = async () => {
    const url = pngDataUrl();
    if (!url) { showToast(t("usage.shareRendering")); return; }
    lastShareOp.set("copy");
    await shareAction.run(
      async () => {
        await Clipboard.writeImage(url);
        showToast(t("usage.shareCopied"));
      },
      { key: "copy", formatError: (err) => t("usage.shareCopyFailed", { message: err instanceof Error ? err.message : String(err) }) },
    );
  };

  const saveSharePng = async () => {
    const url = pngDataUrl();
    if (!url) { showToast(t("usage.shareRendering")); return; }
    lastShareOp.set("save");
    await shareAction.run(
      async () => {
        const target = await FileDialog.saveFile({
          fileName: `cairn-usage-${today()}.png`,
          title: t("usage.shareExportTitle"),
          buttonLabel: t("usage.shareSaveBtn"),
          filters: [{ name: t("usage.shareFilterName"), extensions: ["png"] }],
        });
        if (!target) return;
        await writeFile(target, dataUrlToPngBytes(url));
        showToast(t("usage.shareSaved", { name: target.split("/").pop() ?? target }));
      },
      { key: "save", formatError: (err) => t("usage.shareSaveFailed", { message: err instanceof Error ? err.message : String(err) }) },
    );
  };

  return (
    <View testID="settings-usage-section" class="gap-4">
      <View class="flex-row items-center gap-2">
        <SegmentedControl
          testIDPrefix="usage-range"
          value={range()}
          options={RANGES.map((r) => ({ id: r.id, label: r.label }))}
          onChange={(id) => {
            range.set(id as UsageRange);
            hovered.set(null);
          }}
        />
        <View class="flex-1" />
        <RefreshButton
          testID="usage-refresh"
          accessibilityLabel={t("usage.refreshLabel")}
          loading={dailyUsageLoading()}
          onPress={() => void loadDailyUsage()}
        />
        <NativePopover
          testID="usage-share-popover"
          open={shareOpen()}
          onOpenChange={(next) => {
            if (next) hovered.set(null);
            shareOpen.set(next);
            if (!next) shareWebView = undefined;
          }}
          holdOpen={shareAction.pending()}
          zoom={1}
          width={540}
          estimatedHeight={468}
          placement="bottom"
          align="end"
          offset={8}
          trigger={({ measure }) => (
            <View class="relative">
              {measure}
              <MacButton
                testID="usage-export-open-btn"
               
                label={t("usage.shareBtn")}
                onPress={openSharePopover}
              />
            </View>
          )}
        >
          <View class="p-4 gap-3">
            <View class="flex-row items-center justify-between gap-2">
              <SegmentedControl
                testIDPrefix="usage-share-theme"
                value={shareTheme()}
                options={[
                  { id: "dark", label: t("usage.themeDark") },
                  { id: "light", label: t("usage.themeLight") },
                ]}
                onChange={(id) => {
                  shareTheme.set(id as "dark" | "light");
                }}
              />
              <Button
                testID="usage-share-privacy-toggle"
                onPressDown={() => hideProjects.update((v) => !v)}
                style={{ borderCurve: "continuous" }}
                class={`h-7 px-3 rounded-[9px] border-[0.5px] items-center justify-center ${
                  hideProjects()
                    ? "bg-foreground/[0.09] border-foreground/[0.14]"
                    : "bg-transparent border-hairline hover:bg-foreground/[0.055]"
                }`}
              >
                <Text class="text-[12px] font-medium text-foreground">
                  {hideProjects() ? t("usage.maskOn") : t("usage.maskOff")}
                </Text>
              </Button>
            </View>

            <View
              class="w-full rounded-[12px] overflow-hidden border-[0.5px] border-hairline"
              style={{ height: 336, borderCurve: "continuous" }}
            >
              <WebView
                testID="usage-share-webview"
                ref={(r) => {
                  shareWebView = r;
                }}
                html={initialShareHtml()}
                allowNavigation={[]}
                incognito
                onLoad={() => pushShareUpdate()}
                onMessage={(e) => {
                  const url = parseShareCardPngMessage(e.data);
                  if (url) pngDataUrl.set(url);
                }}
                class="flex-1"
              />
            </View>

            <View class="flex-row items-center gap-2">
              <View class="flex-1" />
              <MacButton testID="usage-export-copy-png" label={t("usage.copyImage")} busy={shareAction.pendingKey() === "copy"} disabled={!pngDataUrl() || shareAction.pending()} onPress={() => void copySharePng()} />
              <MacButton testID="usage-export-save-png" label={t("usage.savePng")} variant="primary" busy={shareAction.pendingKey() === "save"} disabled={!pngDataUrl() || shareAction.pending()} onPress={() => void saveSharePng()} />
            </View>
            <InlineErrorSlot slotTestID="usage-share-error-slot" testID="usage-share-error" message={shareAction.error()} onRetry={() => void (lastShareOp() === "copy" ? copySharePng() : saveSharePng())} onDismiss={shareAction.clearError} compact class="pt-1.5" />
          </View>
        </NativePopover>
      </View>

      <View testID="usage-chart-card" class="overflow-hidden rounded-[16px] border-[0.5px] border-hairline bg-card" style={{ borderCurve: "continuous" }}>
        <View class="gap-4 p-4">
          <If when={dailyUsageError()}>
            <View class="flex-row items-center gap-2 rounded-[12px] bg-foreground/[0.04] py-1.5 pl-3 pr-1.5">
              <Text class="flex-1 text-[12px] text-muted-foreground">{t("usage.loadError", { error: dailyUsageError() ?? "" })}</Text>
              <MacButton label={t("usage.retry")} onPress={() => void loadDailyUsage()} />
            </View>
          </If>
          <View class="flex-row items-end gap-4">
            <View class="flex-1 gap-0.5">
              <Text testID="usage-readout" class="text-[12px] text-muted-foreground">
                {hovered() ? dayLabel(hovered()!) : t("usage.totalLabel", { title: shownRange().title })}
              </Text>
              <If when={firstLoad()}>
                <View class="h-[34px] justify-center">
                  <Skeleton width={120} height={24} />
                </View>
              </If>
              <If when={!firstLoad()}>
                <Text testID="usage-total" class={`font-mono ${TYPE.metricPage} text-foreground`} style={TABULAR_STYLE}>
                  {formatCompactTokens(headline())}
                </Text>
              </If>
              <Text class="h-4 text-[12px] text-muted-foreground">{costNote()}</Text>
            </View>
            <Each of={SOURCES} key={(s) => s.id}>
              {(source) => (
                <View testID={`usage-source-${source().id}`} class="items-end gap-0.5 pb-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <View class={`h-2 w-2 rounded-[2.5px] ${source().fill}`} />
                    <Text class="text-[12px] text-muted-foreground">{source().label}</Text>
                  </View>
                  <Text class="font-mono text-[13px] font-medium text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{formatCompactTokens(sourceTokens(source().id))}</Text>
                </View>
              )}
            </Each>
          </View>

          <If when={firstLoad()}>
            <Skeleton width="100%" height={CHART_HEIGHT} radius={10} />
          </If>
          <If when={!firstLoad() && range() !== "year"}>
            <UsageBars bars={usageBars(rawDays(), today(), shownRange().span)} hovered={hovered()} onHover={(d) => hovered.set(d)} />
          </If>
          <If when={!firstLoad() && range() === "year"}>
            <UsageHeatmap grid={usageGrid(rawDays(), today())} onHover={(d) => hovered.set(d)} />
          </If>
        </View>

        <View class="flex-row border-t-[0.5px] border-hairline px-4 py-3">
          <Each of={metrics()} key={(m) => m.label}>
            {(m) => (
              <View class="flex-1 gap-0.5">
                <Text class="text-[12px] text-muted-foreground">{m().label}</Text>
                <Text class="text-[15px] font-medium text-foreground"><Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{m().value}</Text>{m().unit ? ` ${m().unit}` : ""}</Text>
              </View>
            )}
          </Each>
        </View>
      </View>

      <Text testID="usage-outside-note" class="px-1 text-[12px] text-muted-foreground leading-[17px]">
        {t("usage.outsideNote")}
      </Text>

      <View testID="usage-breakdown" class="gap-2 rounded-[16px] border-[0.5px] border-hairline bg-card p-2" style={{ borderCurve: "continuous" }}>
        <View class="flex-row items-center px-1 pt-1">
          <SegmentedControl
            testIDPrefix="usage-breakdown"
            size="sm"
            value={breakdown()}
            options={[
              { id: "models", label: t("usage.tab.models") },
              { id: "projects", label: t("usage.tab.projects") },
              { id: "providers", label: t("usage.tab.providers") },
              { id: "tools", label: t("usage.tab.tools") },
              { id: "machines", label: t("usage.tab.machines") },
              { id: "kinds", label: t("usage.tab.kinds") },
              { id: "conversations", label: t("usage.tab.conversations") },
            ]}
            onChange={(id) => breakdown.set(id as Breakdown)}
          />
          <If when={!isPhone}>
            <Text class="flex-1 pr-1.5 text-right text-[12px] text-muted-foreground">
              {breakdown() === "conversations" ? t("usage.noteConversations") : breakdown() === "machines" ? t("usage.noteMachines", { title: shownRange().title }) : breakdown() === "tools" ? t("usage.noteTools", { title: shownRange().title }) : shownRange().title}
            </Text>
          </If>
        </View>
        <AppScroll fadeEdges style={isPhone ? undefined : { height: 300 }}>
          <If when={firstLoad()}>
            <SkeletonRows label={t("usage.loading")} />
          </If>
          <If when={!firstLoad() && rows().length === 0}>
            <EmptyState title={t("usage.empty")} />
          </If>
          <Each of={firstLoad() ? [] : shownRows()} key={(r) => `${breakdown()}:${r.id}`}>
            {(row) => (
              <BreakdownRow label={row().label} note={row().note} tokens={row().tokens} peak={Math.max(...shownRows().map((r) => r.tokens))} mark={row().mark?.()} />
            )}
          </Each>
        </AppScroll>
      </View>
    </View>
  );
}
