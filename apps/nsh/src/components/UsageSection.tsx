import { writeFile } from "fs/promises";
import { Clipboard, effect, type JSX, Scroll, signal, Text, View, WebView, type WebViewRef } from "nsh";
import { Button } from "nsh/base";
import { pickSavePath } from "nsh/desktop";
import { formatCompactTokens, providerName } from "../lib/format";
import {
  filterDaysByRange,
  formatUsageCostSummary,
  localDay,
  type UsageBar,
  usageBars,
  type UsageGrid,
  type UsageRange,
  usageGrid,
  usageSummary,
} from "../lib/usage-model";
import {
  buildShareCardPayload,
  buildUsageShareCardHtml,
  dataUrlToPngBytes,
  parseShareCardPngMessage,
} from "../lib/usage-share-card";
import {
  bootstrapData,
  conversationUsage,
  dailyUsage,
  dailyUsageError,
  dailyUsageLoading,
  loadDailyUsage,
  showToast,
} from "../store/app-store";
import { Icon, machineIconName, ModelMark, SourceMark } from "../ui/icons";
import { Skeleton, SkeletonRows, Spinner } from "../ui/loading";
import { MacButton, NativePopover, PopoverPrimaryPill, SegmentedControl } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { ELEVATION, FILL, HEATMAP_BG_CLASSES } from "../ui/surface-tokens";

const CELL = 9.5;
const CELL_GAP = 2;
const CHART_HEIGHT = 128;
const ROWS_SHOWN = 8;

type SourceId = "coordinator" | "tasks" | "outside";
type Breakdown = "models" | "projects" | "providers" | "machines" | "kinds" | "conversations";

const SOURCES: readonly { id: SourceId; label: string; fill: string }[] = [
  { id: "coordinator", label: "主对话", fill: "bg-heat-4" },
  { id: "tasks", label: "任务", fill: "bg-heat-3" },
  { id: "outside", label: "Cairn 之外", fill: "bg-heat-2" },
];

const RANGES: readonly { id: UsageRange; label: string; title: string; span: number }[] = [
  { id: "30d", label: "30 天", title: "近 30 天", span: 30 },
  { id: "90d", label: "90 天", title: "近 90 天", span: 90 },
  { id: "year", label: "一年", title: "过去一年", span: 365 },
];

function pctLabel(share: number): string {
  if (share <= 0) return "0%";
  if (share < 0.005) return "<1%";
  return `${Math.round(share * 100)}%`;
}

function dayLabel(date: string): string {
  const [, month, day] = date.split("-").map(Number);
  return `${month}月${day}日`;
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
      <View testID="usage-heatmap-grid" class="flex-row gap-1.5">
        <View class="pt-[15px]" style={{ gap: CELL_GAP }}>
          <Each of={["一", "", "三", "", "五", "", ""]} key={(l, i) => `${i}:${l}`}>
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
                    {m()}月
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
      <Text class="w-16 text-right text-[13px] text-foreground">{formatCompactTokens(props.tokens)}</Text>
    </View>
  );
}

export function UsageSection() {
  const range = signal<UsageRange>("30d");
  const breakdown = signal<Breakdown>("models");
  const hovered = signal<string | null>(null);
  const shareOpen = signal(false);
  const shareTheme = signal<"dark" | "light">("dark");
  const hideProjects = signal(true);
  const initialShareHtml = signal("");
  const pngDataUrl = signal<string | null>(null);
  const savingPng = signal(false);
  let shareWebView: WebViewRef | undefined;

  const today = () => localDay();
  const cairnProjects = () => (bootstrapData()?.projects ?? []).map((p) => ({ id: p.id, name: p.name }));
  const rawDays = () => dailyUsage()?.days ?? [];
  const knownProjects = () => [...(dailyUsage()?.projects ?? []), ...cairnProjects()];
  const machineOf = (id: string) => (bootstrapData()?.machines ?? []).find((m) => m.id === id);
  const machineName = (id: string) =>
    machineOf(id)?.name ||
    (dailyUsage()?.machines ?? []).find((m) => m.id === id)?.name ||
    "已移除的电脑";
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
    return info.isPartial ? `其中有标价的部分约 ${info.display}` : `按标价约 ${info.display}`;
  };
  const metrics = () => [
    { label: "用过的天数", value: `${summary().usedDays} 天` },
    { label: "平均每天", value: formatCompactTokens(summary().usedDays > 0 ? Math.round(summary().total / summary().usedDays) : 0) },
    { label: "缓存命中", value: pctLabel(summary().cacheHit ?? 0) },
    { label: "跑过的任务", value: `${summary().tasksRun} 个` },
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
        return s.projects.map((p) => ({ id: p.id, label: p.name, tokens: p.tokens, mark: () => <Icon name="folder" size={15} tone="muted" /> }));
      case "providers":
        return s.providers.map((p) => ({ id: p.provider, label: p.label, tokens: p.tokens, mark: () => <SourceMark provider={p.provider} size={15} /> }));
      case "machines":
        return s.machines.map((m) => ({ id: m.id, label: machineName(m.id), tokens: m.tokens, mark: () => <Icon name={machineIconName(machineOf(m.id))} size={15} tone="muted" /> }));
      case "kinds":
        return [
          { id: "input", label: "输入", tokens: s.input },
          { id: "output", label: "输出", tokens: s.output },
          { id: "cache-read", label: "缓存读取", tokens: s.cacheRead },
          { id: "cache-write", label: "缓存写入", tokens: s.cacheWrite },
        ].filter((k) => k.tokens > 0);
      case "conversations":
        return (conversationUsage()?.conversations ?? []).map((c) => ({
          id: c.id, label: c.title || "未命名会话", note: c.kind === "coordinator" ? "主对话" : "任务", tokens: c.tokens,
          mark: () => <Icon name="message" size={15} tone="muted" />,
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
        rangeLabel: "过去一年",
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
    initialShareHtml.set(buildUsageShareCardHtml(sharePayload()));
    pngDataUrl.set(null);
    shareOpen.set(true);
  };

  const copySharePng = async () => {
    const url = pngDataUrl();
    if (!url) {
      showToast("分享图仍在渲染，请稍候");
      return;
    }
    try {
      await Clipboard.writeImage(url);
      showToast("已复制高清分享图到剪贴板");
    } catch (err) {
      showToast(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const saveSharePng = async () => {
    const url = pngDataUrl();
    if (!url) {
      showToast("分享图仍在渲染，请稍候");
      return;
    }
    savingPng.set(true);
    try {
      const target = await pickSavePath({
        fileName: `cairn-usage-${today()}.png`,
        title: "导出用量分享图",
        buttonLabel: "保存 PNG",
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!target) return;
      const bytes = dataUrlToPngBytes(url);
      await writeFile(target, bytes);
      showToast(`已保存 PNG：${target.split("/").pop() ?? target}`);
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      savingPng.set(false);
    }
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
        <Button
          testID="usage-refresh"
          accessibilityLabel="刷新用量"
          disabled={dailyUsageLoading()}
          onPress={() => void loadDailyUsage()}
          class={`h-7 w-7 items-center justify-center rounded-full ${FILL.idle}`}
        >
          <If when={dailyUsageLoading()}>
            <Spinner size={14} />
          </If>
          <If when={!dailyUsageLoading()}>
            <Icon name="refresh" size={14} tone="fg" />
          </If>
        </Button>
        <NativePopover
          testID="usage-share-popover"
          open={shareOpen()}
          onOpenChange={(next) => {
            shareOpen.set(next);
            if (!next) shareWebView = undefined;
          }}
          holdOpen={savingPng()}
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
                size="sm"
                variant={shareOpen() ? "primary" : "default"}
                label="分享图…"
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
                  { id: "dark", label: "深色" },
                  { id: "light", label: "浅色" },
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
                    : "bg-transparent border-hairline hover:bg-foreground/[0.04]"
                }`}
              >
                <Text class="text-[12px] font-medium text-foreground">
                  {hideProjects() ? "星号打码已开启" : "星号打码"}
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
              <Button
                testID="usage-export-copy-png"
                disabled={!pngDataUrl()}
                onPress={() => void copySharePng()}
                class={`h-9 rounded-full px-4 border-[0.5px] border-button-border bg-button ${ELEVATION.control} items-center justify-center shrink-0 ${
                  pngDataUrl() ? "hover:bg-foreground/[0.05] active:bg-button-active" : "opacity-45"
                }`}
              >
                <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  复制图片
                </Text>
              </Button>
              <View class="flex-1">
                <PopoverPrimaryPill
                  testID="usage-export-save-png"
                  icon="download"
                  label={savingPng() ? "保存中…" : "保存 PNG…"}
                  disabled={!pngDataUrl() || savingPng()}
                  onPress={() => void saveSharePng()}
                />
              </View>
            </View>
          </View>
        </NativePopover>
      </View>

      <View testID="usage-chart-card" class="overflow-hidden rounded-[16px] border-[0.5px] border-hairline bg-card" style={{ borderCurve: "continuous" }}>
        <View class="gap-4 p-4">
          <If when={dailyUsageError()}>
            <View class="flex-row items-center gap-2 rounded-[12px] bg-foreground/[0.04] py-1.5 pl-3 pr-1.5">
              <Text class="flex-1 text-[12px] text-muted-foreground">Cairn 的用量没有读出来：{dailyUsageError()}</Text>
              <MacButton size="sm" label="重试" onPress={() => void loadDailyUsage()} />
            </View>
          </If>
          <View class="flex-row items-end gap-4">
            <View class="flex-1 gap-0.5">
              <Text testID="usage-readout" class="text-[12px] text-muted-foreground">
                {hovered() ? dayLabel(hovered()!) : `${shownRange().title}总用量`}
              </Text>
              <If when={firstLoad()}>
                <View class="h-[34px] justify-center">
                  <Skeleton width={120} height={24} />
                </View>
              </If>
              <If when={!firstLoad()}>
                <Text testID="usage-total" class="text-[28px] font-semibold text-foreground leading-[34px]">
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
                  <Text class="text-[13px] font-medium text-foreground">{formatCompactTokens(sourceTokens(source().id))}</Text>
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
                <Text class="text-[15px] font-medium text-foreground">{m().value}</Text>
              </View>
            )}
          </Each>
        </View>
      </View>

      <Text testID="usage-outside-note" class="px-1 text-[12px] text-muted-foreground leading-[17px]">
        「Cairn 之外」是每台电脑上直接用 Claude Code、Codex、OpenCode 和 Antigravity 的量。电脑只把每天的合计发到你的 Cairn 服务器，对话内容和文件路径留在本机。
      </Text>

      <View testID="usage-breakdown" class="gap-2 rounded-[16px] border-[0.5px] border-hairline bg-card p-2" style={{ borderCurve: "continuous" }}>
        <View class="flex-row items-center px-1 pt-1">
          <SegmentedControl
            testIDPrefix="usage-breakdown"
            value={breakdown()}
            options={[
              { id: "models", label: "模型" },
              { id: "projects", label: "项目" },
              { id: "providers", label: "服务商" },
              { id: "machines", label: "电脑" },
              { id: "kinds", label: "类型" },
              { id: "conversations", label: "会话" },
            ]}
            onChange={(id) => breakdown.set(id as Breakdown)}
          />
          <Text class="flex-1 pr-1.5 text-right text-[12px] text-muted-foreground">
            {breakdown() === "conversations" ? "只含 Cairn 里的会话，过去一年" : breakdown() === "machines" ? `只含 Cairn 之外，${shownRange().title}` : shownRange().title}
          </Text>
        </View>
        <View>
          <If when={firstLoad()}>
            <SkeletonRows label="正在读取用量" />
          </If>
          <If when={!firstLoad() && rows().length === 0}>
            <EmptyState title="这段时间还没有用量" />
          </If>
          <Each of={firstLoad() ? [] : shownRows()} key={(r) => `${breakdown()}:${r.id}`}>
            {(row) => (
              <BreakdownRow label={row().label} note={row().note} tokens={row().tokens} peak={Math.max(...shownRows().map((r) => r.tokens))} mark={row().mark?.()} />
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}
