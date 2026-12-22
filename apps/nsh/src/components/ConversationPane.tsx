import {
  cleanup,
  Clipboard,
  untracked,
  createMotion,
  Easing,
  effect,
  Image,
  platform,
  Scroll,
  signal,
  Text,
  View,
  type InputRef,
  keymap,
  type Bounds,
  type JSX,
  type ViewRef,
  Overlay,
  type ScrollRef,
} from "nsh";
import { Button, Input, TextView, TitleBar } from "nsh/base";
import { fetchAttachmentDataUri } from "../api/cairn-client";
import { composerNeedsTwoRows } from "../lib/composer-layout";
import { type MessageImage, splitMessageAttachments } from "../lib/message-attachments";
import type { CairnArtifact, OarStreamRecord } from "../api/types";
import {
  extractMessageText,
  extractMessageWorkSteps,
  extractQuestionBlock,
  formatBytes,
  formatDurationShort,
  isPureSystemNoise,
  phaseLabel,
  phaseTone,
  type ExtractedWorkStep,
} from "../lib/format";
import {
  appZoom,
  hostConfig,
  activeRun,
  activeTodos,
  activeView,
  answerQuestion,
  artifacts,
  bootstrapData,
  chooseConversationModel,
  chooseThinkingLevel,
  connectionError,
  connectionState,
  currentConversationId,
  currentModelMeta,
  currentProject,
  currentTodo,
  liveStreamText,
  liveStreamThinking,
  loadCurrentMessages,
  messages,
  messagesError,
  messagesLoading,
  modelCatalog,
  type ModelSwitchMark,
  modelSwitchMarks,
  oarError,
  oarLoading,
  oarRecords,
  openNativeMenu,
  openArtifact,
  openSettings,
  pendingAttachments,
  pickAndUploadFiles,
  pickAndUploadImages,
  pickableModelGroups,
  quotedSnippet,
  recentModels,
  removePendingAttachment,
  retryActiveChief,
  rightOpen,
  runTodoAction,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  selectionQuote,
  selectView,
  sendingMessage,
  setRightTab,
  settingsCache,
  showToast,
  sidebarOpen,
  stopActiveRun,
  submitMessage,
  viewKeyOf,
} from "../store/app-store";
import { Icon, ModelMark, SourceMark } from "../ui/icons";
import type { MenuItem } from "nsh/desktop";
import {
  ContextRing,
  composerSurfaceClass,
  composerSurfaceStyle,
  NativePopover,
  NativePressButton,
  NativeMenuButton,
  popupMenuAt,
  glassCapsuleStyle,
  glassTrackStyle,
  StatusBadge,
} from "../ui/primitives";
import { NativeTooltip } from "../ui/native-tooltip";

const isMac = platform.os === "macos";

const TOP_EDGE_FADE = "linear-gradient(to bottom, transparent 0px, black 26px)";

const TEXTVIEW_MENU = [
  { id: "copy", label: "复制" },
  { id: "quote", label: "引用追问" },
] as const;

function hasComplexMarkdown(text: string): boolean {
  return (
    text.includes("```") ||
    text.includes("\n|") ||
    /^#{1,6}\s/m.test(text) ||
    /^\s*[-*+]\s/m.test(text) ||
    /^\s*\d+\.\s/m.test(text) ||
    /\[[^\]]+\]\([^)]+\)/.test(text) ||
    text.includes("**") ||
    text.includes("`")
  );
}

interface GroupedOarItem {
  key: string;
  kind: "assistant" | "user" | "work" | "question" | "approval" | "error";
  text: string;
  title?: string;
  durationMs?: number;
  steps?: ExtractedWorkStep[];
  at?: number;
}

function toolIconFor(name: string): ExtractedWorkStep["icon"] {
  const n = name.toLowerCase();
  if (n.includes("git")) return "git-branch";
  if (n.includes("search") || n.includes("grep") || n.includes("find") || n.includes("scan"))
    return "search";
  if (n.includes("read") || n.includes("write") || n.includes("edit") || n.includes("file"))
    return "file";
  if (n.includes("mcp") || n.includes("fetch") || n.includes("http")) return "plug";
  return "terminal";
}

function commandOfPayload(p: Record<string, unknown>): string | undefined {
  for (const k of ["command", "cmd"]) {
    if (typeof p[k] === "string" && p[k].trim()) return p[k].trim();
  }
  for (const k of ["input", "args", "rawInput", "arguments"]) {
    const v = p[k];
    if (!v || typeof v !== "object") continue;
    const rec = v as Record<string, unknown>;
    if (typeof rec.command === "string" && rec.command.trim()) return rec.command.trim();
    if (typeof rec.CommandLine === "string" && rec.CommandLine.trim()) return rec.CommandLine.trim();
    if (typeof rec.cmd === "string" && rec.cmd.trim()) return rec.cmd.trim();
    if (typeof rec.path === "string" && rec.path.trim()) return rec.path.trim();
    if (typeof rec.query === "string" && rec.query.trim()) return rec.query.trim();
  }
  if (p.output && typeof p.output === "object") {
    const out = p.output as Record<string, unknown>;
    if (typeof out.branch === "string" && out.branch) return out.branch;
  }
  return undefined;
}

function groupOarRecords(records: OarStreamRecord[]): GroupedOarItem[] {
  const out: GroupedOarItem[] = [];
  for (const rec of records) {
    const p = rec.payload ?? {};
    if (rec.kind === "assistant") {
      const chunk = typeof p.text === "string" ? p.text : "";
      if (!chunk) continue;
      const last = out[out.length - 1];
      if (last && last.kind === "assistant") {
        last.text += chunk;
      } else {
        out.push({ key: `a-${rec.globalSeq}`, kind: "assistant", text: chunk, at: rec.at });
      }
    } else if (rec.kind === "thinking" || rec.kind === "tool") {
      const isThinking = rec.kind === "thinking";
      const thinkingText = isThinking
        ? typeof p.text === "string"
          ? p.text
          : typeof p.thinking === "string"
            ? p.thinking
            : ""
        : "";
      if (isThinking && !thinkingText.trim()) continue;
      const toolTitle =
        (typeof p.title === "string" && p.title) ||
        (typeof p.name === "string" && p.name) ||
        (typeof p.type === "string" && p.type) ||
        "Run Command";
      const toolStatus =
        (typeof p.result === "string" && p.result) ||
        (typeof p.stage === "string" && p.stage) ||
        undefined;
      const command = isThinking ? undefined : commandOfPayload(p);
      const rawOut = p.output ?? p.rawOutput ?? p.text;
      const toolDetail =
        rawOut !== undefined && rawOut !== null
          ? typeof rawOut === "string"
            ? rawOut
            : JSON.stringify(rawOut, null, 2)
          : "";

      const last = out[out.length - 1];
      const step: ExtractedWorkStep = isThinking
        ? {
            key: `th-${rec.globalSeq}`,
            kind: "thinking",
            title: "思考",
            detail: thinkingText,
            icon: "search",
          }
        : {
            key: `t-${rec.globalSeq}`,
            kind: "tool",
            title: toolTitle,
            command,
            detail: toolDetail,
            status: toolStatus,
            icon: toolIconFor(toolTitle),
          };

      if (last && last.kind === "work" && last.steps) {
        if (isThinking && last.steps[last.steps.length - 1]?.kind === "thinking") {
          last.steps[last.steps.length - 1].detail += thinkingText;
        } else {
          last.steps.push(step);
        }
        if (rec.at && last.at && rec.at > last.at) {
          last.durationMs = rec.at - last.at;
        }
      } else {
        out.push({
          key: `w-${rec.globalSeq}`,
          kind: "work",
          text: "",
          steps: [step],
          durationMs: 0,
          at: rec.at,
        });
      }
    } else if (rec.kind === "user") {
      const txt = typeof p.text === "string" ? p.text : JSON.stringify(p);
      out.push({ key: `u-${rec.globalSeq}`, kind: "user", text: txt, at: rec.at });
    } else if (rec.kind === "error") {
      const txt = typeof p.message === "string" ? p.message : JSON.stringify(p);
      out.push({ key: `e-${rec.globalSeq}`, kind: "error", text: txt, at: rec.at });
    } else if (rec.kind === "question" || rec.kind === "approval") {
      out.push({
        key: `q-${rec.globalSeq}`,
        kind: rec.kind,
        title: typeof p.title === "string" ? p.title : rec.kind === "question" ? "等待答复" : "等待审批",
        text:
          typeof p.text === "string"
            ? p.text
            : typeof p.question === "string"
              ? p.question
              : JSON.stringify(p, null, 2),
        at: rec.at,
      });
    }
  }
  return out;
}

function workSummaryLabel(steps: ExtractedWorkStep[], durationMs?: number): string {
  const dur = formatDurationShort(durationMs ?? 0);
  if (dur) return `Worked for ${dur}`;
  const toolCount = steps.filter((s) => s.kind === "tool").length;
  if (toolCount > 0) return `Completed ${toolCount} step${toolCount > 1 ? "s" : ""}`;
  return "Thought process";
}

function ToolStepCard(props: { step: ExtractedWorkStep }) {
  const open = signal(false);
  const s = () => props.step;
  const cmdPreview = () => {
    if (s().command) return s().command!.replace(/\s+/g, " ").slice(0, 72);
    if (s().status) return s().status!;
    return "";
  };

  return (
    <View class="w-full gap-1.5">
      <Button
        testID="work-tool-row"
        onPress={() => open.update((v) => !v)}
        class="self-start max-w-full flex-row items-center gap-2 py-0.5 hover:opacity-85 active:opacity-65 transition-opacity"
      >
        <Icon name={s().icon} size={13.5} tone="muted" />
        <Text class="text-[14px] font-medium text-foreground shrink-0">{s().title}</Text>
        <If when={cmdPreview().length > 0}>
          <Text class="text-[13.5px] font-mono text-muted-foreground flex-1" style={{ numberOfLines: 1 }}>
            {cmdPreview()}
          </Text>
        </If>
        <Icon name={open() ? "chevron-down" : "chevron-right"} size={14} tone="muted" />
      </Button>

      <If when={open() && (Boolean(s().command) || Boolean(s().detail))}>
        <View
          testID="work-tool-card"
          class="w-full rounded-xl border border-hairline bg-code-surface overflow-hidden"
        >
          <If when={Boolean(s().command)}>
            <View class="flex-row items-start justify-between gap-2 bg-code-header px-3.5 py-2.5 border-b border-hairline">
              <Text class="flex-1 text-[13px] font-mono text-foreground" style={{ numberOfLines: 4 }}>
                $ {s().command}
              </Text>
              <Button
                accessibilityLabel="复制命令"
                onPress={() => {
                  void Clipboard.writeText(s().command ?? "");
                  showToast("已复制命令");
                }}
                class="h-5 w-5 rounded items-center justify-center hover:bg-sidebar-accent/55 shrink-0"
              >
                <Icon name="copy" size={13} tone="muted" />
              </Button>
            </View>
          </If>
          <If when={Boolean(s().detail)}>
            <View class="px-3.5 py-2.5">
              <Text
                class="text-[12.5px] font-mono text-muted-foreground leading-[20px]"
                style={{ numberOfLines: 14 }}
              >
                {s().detail.slice(0, 1800)}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

function WorkTraceDisclosure(props: {
  steps: ExtractedWorkStep[];
  durationMs?: number;
  testID?: string;
}) {
  const layer2Open = signal(false);
  const groupOpen = signal(true);
  const thinkingSteps = () => props.steps.filter((s) => s.kind === "thinking");
  const toolSteps = () => props.steps.filter((s) => s.kind === "tool");
  const groupTitle = () => {
    const count = toolSteps().length;
    if (count === 0) return "";
    const first = toolSteps()[0]?.title ?? "步骤";
    return count === 1 ? `Running ${first}` : `工具执行步骤（${count}）`;
  };

  return (
    <If when={props.steps.length > 0}>
      <View testID={props.testID ?? "oar-work-group"} class="w-full max-w-[760px] gap-2 pl-1">
        <Button
          onPress={() => layer2Open.update((v) => !v)}
          class="self-start flex-row items-center gap-1 py-0.5 hover:opacity-80 active:opacity-60 transition-opacity"
        >
          <Text class="text-[14px] font-medium text-muted-foreground">
            {workSummaryLabel(props.steps, props.durationMs)}
          </Text>
          <Icon name={layer2Open() ? "chevron-down" : "chevron-right"} size={12.5} tone="muted" />
        </Button>

        <If when={layer2Open()}>
          <View class="gap-2.5 pl-0.5 pb-1">
            <Each of={thinkingSteps()} key={(t) => t.key}>
              {(th) => (
                <Text class="text-[14.5px] text-foreground/90 leading-[24px]">
                  {th().detail.trim().slice(0, 800)}
                </Text>
              )}
            </Each>

            <If when={toolSteps().length > 0}>
              <View class="gap-1.5">
                <Button
                  onPress={() => groupOpen.update((v) => !v)}
                  class="self-start flex-row items-center gap-1 py-0.5 hover:opacity-80"
                >
                  <Text class="text-[13.5px] font-medium text-muted-foreground">{groupTitle()}</Text>
                  <Icon name={groupOpen() ? "chevron-down" : "chevron-right"} size={11.5} tone="muted" />
                </Button>

                <If when={groupOpen()}>
                  <View class="gap-2 pl-0.5">
                    <Each of={toolSteps()} key={(s) => s.key}>
                      {(step) => <ToolStepCard step={step()} />}
                    </Each>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}

function OarRecordRow(props: { item: GroupedOarItem }) {
  const it = () => props.item;

  return (
    <View class={it().kind === "user" ? "items-end" : "items-start gap-2 w-full"}>
      <If when={it().kind === "user"}>
        <UserBubble text={it().text} />
      </If>

      <If when={it().kind === "work"}>
        <WorkTraceDisclosure
          testID="oar-work-group"
          steps={it().steps ?? []}
          durationMs={it().durationMs}
        />
      </If>

      <If when={it().kind === "assistant"}>
        <View
          testID="assistant-bubble"
          class="max-w-full pr-6"
        >
          <If when={hasComplexMarkdown(it().text)}>
            <TextView
              markdown={it().text}
              links="open"
              selectable
              contextMenu={[...TEXTVIEW_MENU]}
              onContextMenuSelect={(e) => {
                if (e.id === "quote")
                  quotedSnippet.set({ msgId: it().key, text: it().text.slice(0, 200) });
              }}
              class="text-[15px] text-foreground leading-[24px]"
            />
          </If>
          <If when={!hasComplexMarkdown(it().text)}>
            <Text class="text-[15px] text-foreground leading-[24px]">{it().text}</Text>
          </If>
        </View>
      </If>

      <If when={it().kind === "error"}>
        <View class="w-full max-w-[680px] rounded-xl border border-status-error/30 bg-status-error-soft p-3">
          <Text class="text-[13.5px] font-medium text-status-error">{it().text}</Text>
        </View>
      </If>

      <If when={it().kind === "question" || it().kind === "approval"}>
        <View class="w-full max-w-[680px] rounded-xl border border-status-waiting/35 bg-status-waiting-soft p-3 gap-1">
          <Text class="text-[13.5px] font-semibold text-status-waiting">{it().title}</Text>
          <Text class="text-[13.5px] text-foreground">{it().text}</Text>
        </View>
      </If>
    </View>
  );
}

function OutputsSummaryCard(props: { items: CairnArtifact[] }) {
  return (
    <If when={props.items.length > 0}>
      <View class="w-full max-w-[540px] rounded-2xl border border-hairline bg-card/60 p-3 gap-2">
        <Text class="text-[13px] font-semibold text-muted-foreground px-1">网页成果</Text>
        <Each of={props.items.slice(0, 4)} key={(a) => a.id}>
          {(art) => (
            <Button
              testID={`output-card-${art().id}`}
              onPress={() => void openArtifact(art())}
              class="flex-row items-center gap-3 rounded-xl px-1.5 py-1.5 hover:bg-sidebar-accent/55 active:scale-[0.99] transition-all"
            >
              <View class="h-10 w-10 rounded-xl bg-muted/80 items-center justify-center shrink-0">
                <Icon name="code" size={16} tone="muted" />
              </View>
              <View class="flex-1 min-w-0">
                <Text class="text-[14px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                  {art().fileName}
                </Text>
                <Text class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  版本 {art().seq}
                </Text>
              </View>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}

function effortDisplayLabel(level?: string | null): string {
  const v = (level ?? "").trim().toLowerCase();
  if (!v || v === "auto") return "Auto";
  if (v === "low") return "Low";
  if (v === "medium") return "Medium";
  if (v === "high") return "High";
  if (v === "max") return "Max";
  return level ?? "Auto";
}

export const modelPickerOpen = signal(false);

const SWITCH_RULE_LEFT = "linear-gradient(to right, transparent, black)";
const SWITCH_RULE_RIGHT = "linear-gradient(to left, transparent, black)";

function ModelSwitchDivider(props: { mark: ModelSwitchMark }) {
  return (
    <View testID={`model-switch-${props.mark.id}`} class="w-full flex-row items-center justify-center gap-3 py-1">
      <View class="h-px w-[150px] bg-foreground/20" style={{ maskImage: SWITCH_RULE_LEFT }} />
      <View class="flex-row items-center gap-1.5">
        <ModelMark provider={props.mark.provider} modelId={props.mark.modelId} size={16} />
        <Text class="text-[14px] text-muted-foreground">已切换到 {props.mark.label}</Text>
      </View>
      <View class="h-px w-[150px] bg-foreground/20" style={{ maskImage: SWITCH_RULE_RIGHT }} />
    </View>
  );
}

function ModelRow(props: {
  testID: string;
  provider: string;
  modelId: string;
  label: string;
  checked: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      selected={props.checked}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-9 flex-row items-center gap-2.5 rounded-[9px] px-2.5 ${
        props.checked ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.055]"
      }`}
    >
      <View class="w-[18px] items-center">
        <ModelMark provider={props.provider} modelId={props.modelId} size={16} />
      </View>
      <Text
        class={`flex-1 text-[13.5px] ${props.checked ? "font-medium text-foreground" : "font-normal text-foreground"}`}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
      <If when={props.checked}>
        <Icon name="check" size={14} tone="fg" />
      </If>
    </Button>
  );
}

function PickerSectionTitle(props: { label: string }) {
  return <Text class="px-2.5 pt-2.5 pb-1 text-[12.5px] text-muted-foreground">{props.label}</Text>;
}

function effortBarCount(level: string | null): number {
  if (level === null) return 0;
  if (level === "none" || level === "minimal" || level === "low") return 1;
  if (level === "medium") return 2;
  if (level === "high") return 3;
  return 4;
}

function EffortRail(props: {
  levels: readonly string[];
  active: string | null;
  onSelect: (level: string | null) => void;
}) {
  let lastWheelAt = 0;
  const stops = () => ["__auto__", ...props.levels];
  const activeStop = () => props.active ?? "__auto__";
  const litBars = () => effortBarCount(props.active);

  const selectStop = (stop: string) => {
    const next = stop === "__auto__" ? null : stop;
    if (next !== props.active) props.onSelect(next);
  };

  const stepBy = (delta: number) => {
    const list = stops();
    const cur = Math.max(0, list.indexOf(activeStop()));
    const nextIdx = Math.max(0, Math.min(list.length - 1, cur + delta));
    const nextStop = list[nextIdx];
    if (nextStop) selectStop(nextStop);
  };

  return (
    <View
      testID="effort-rail"
      onWheel={(e) => {
        const now = Date.now();
        if (now - lastWheelAt < 120) return;
        const delta = Math.abs(e.delta.y) >= Math.abs(e.delta.x) ? -e.delta.y : e.delta.x;
        if (Math.abs(delta) < 1) return;
        lastWheelAt = now;
        stepBy(delta > 0 ? 1 : -1);
      }}
      class="h-10 border-t-[0.5px] border-foreground/[0.08] px-3 flex-row items-center justify-between gap-2.5 bg-foreground/[0.02]"
    >
      <View class="flex-row items-center gap-2 shrink-0">
        <View class="flex-row items-end gap-[2px] h-[14px]">
          <Each of={[5, 8, 11, 14]} key={(h) => String(h)}>
            {(barH, idx) => (
              <View
                style={{ width: 2.5, height: barH(), borderRadius: 1.5 }}
                class={
                  activeStop() === "__auto__"
                    ? "bg-foreground/35"
                    : idx() < litBars()
                      ? "bg-foreground/80"
                      : "bg-foreground/[0.15]"
                }
              />
            )}
          </Each>
        </View>
        <Text class="text-[12px] font-medium text-muted-foreground">推理</Text>
      </View>

      <View
        class="h-7 flex-row items-center rounded-[8px] bg-foreground/[0.06] p-[2px] gap-0.5"
        style={{ borderCurve: "continuous" }}
      >
        <Each of={stops()} key={(s) => s}>
          {(stop) => {
            const selected = () => activeStop() === stop();
            const label = () => (stop() === "__auto__" ? "Auto" : effortDisplayLabel(stop()));
            const testId = () => (stop() === "__auto__" ? "effort-option-auto" : `effort-option-${stop()}`);
            return (
              <Button
                testID={testId()}
                selected={selected()}
                onPressDown={() => selectStop(stop())}
                onMouseMove={(e) => {
                  if (e.pressedButton) selectStop(stop());
                }}
                style={{ borderCurve: "continuous" }}
                class={`h-6 px-2 rounded-[6px] items-center justify-center ${
                  selected()
                    ? "bg-background/90 border-[0.5px] border-foreground/[0.1] shadow-xs"
                    : "border-[0.5px] border-transparent hover:bg-foreground/[0.04]"
                }`}
              >
                <Text
                  class={`text-[12px] ${
                    selected() ? "font-medium text-foreground" : "font-normal text-muted-foreground"
                  }`}
                >
                  {label()}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function ModelPickerPopover(props: { compact: boolean }) {
  const query = signal("");
  const activeKey = signal<string>("__recent__");
  const groups = () => pickableModelGroups();

  const isCurrent = (provider: string, modelId: string, label: string) => {
    const sel = selectedModelChoice();
    if (sel) return sel.provider === provider && sel.modelId === modelId;
    return selectedModelLabel() === label;
  };

  const choose = (m: { provider: string; modelId: string; label: string; thinkingDefault?: string }) => {
    modelPickerOpen.set(false);
    query.set("");
    void chooseConversationModel(m.provider, m.modelId, m.label, m.thinkingDefault ?? null);
  };

  const recent = () => {
    const pickable = new Set(groups().flatMap((g) => g.models.map((m) => `${m.provider}:${m.modelId}`)));
    return recentModels().filter((m) => pickable.has(`${m.provider}:${m.modelId}`));
  };

  const resolvedKey = () => {
    const cur = activeKey();
    if (cur === "__recent__" && recent().length > 0) return cur;
    if (groups().some((g) => g.key === cur)) return cur;
    if (recent().length > 0) return "__recent__";
    return groups()[0]?.key ?? "";
  };

  const currentGroup = () => groups().find((g) => g.key === resolvedKey()) ?? null;

  const rightModels = () => {
    const q = query().trim().toLowerCase();
    if (q) {
      return groups().flatMap((g) =>
        g.models.filter((m) => `${m.label} ${m.modelId} ${g.label}`.toLowerCase().includes(q)),
      );
    }
    if (resolvedKey() === "__recent__") return recent();
    return currentGroup()?.models ?? [];
  };

  const rightTitle = () => {
    if (query().trim().length > 0) return "搜索结果";
    if (resolvedKey() === "__recent__") return "最近使用";
    return currentGroup()?.label ?? "模型";
  };

  const levels = () => {
    const raw = currentModelMeta()?.thinkingLevels ?? [];
    return raw.length > 0 ? raw : ["low", "medium", "high"];
  };
  const activeEffort = () => selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null;

  return (
    <NativePopover
      testID="model-picker-browser"
      zoom={appZoom()}
      open={modelPickerOpen()}
      onOpenChange={(open) => {
        modelPickerOpen.set(open);
        if (!open) query.set("");
        else {
          const selProvider = selectedModelChoice()?.provider;
          if (selProvider && groups().some((g) => g.key === selProvider)) activeKey.set(selProvider);
        }
      }}
      width={488}
      estimatedHeight={377}
      fixedHeight={377}
      placement="top"
      align="end"
      offset={14}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativeTooltip
          text="模型与推理强度"
          keys={["⇧", "⌘", "M"]}
          disabled={modelPickerOpen()}
          testID="tooltip-model-picker"
        >
          <NativePressButton
            testID="model-picker-trigger"
            active={modelPickerOpen()}
            onHover={warmAnchor}
            onPressDown={toggle}
            accessibilityLabel={`切换模型与推理强度，${selectedModelLabel()}，${effortDisplayLabel(activeEffort())}`}
            class="h-[30px] rounded-full px-2.5 flex-row items-center gap-1.5 shrink-0"
          >
            {measure}
            <ModelMark
              provider={selectedModelChoice()?.provider}
              modelId={selectedModelChoice()?.modelId ?? selectedModelLabel()}
              size={15}
            />
            <If when={!props.compact}>
              <Text class="text-[13.5px] font-medium text-foreground max-w-[160px]" style={{ numberOfLines: 1 }}>
                {selectedModelLabel()}
              </Text>
              <Text class="text-[13px] text-muted-foreground">·</Text>
              <Text class="text-[13px] text-muted-foreground">{effortDisplayLabel(activeEffort())}</Text>
            </If>
          </NativePressButton>
        </NativeTooltip>
      )}
    >
      <View class="w-full">
        <View class="flex-row" style={{ height: 296 }}>
          <View class="w-[158px] border-r-[0.5px] border-foreground/[0.08] bg-foreground/[0.03] shrink-0">
            <Scroll class="flex-1" contentClass="p-1.5 gap-0.5">
              <If when={recent().length > 0}>
                <Button
                  testID="provider-tab-recent"
                  onPressDown={() => activeKey.set("__recent__")}
                  style={{ borderCurve: "continuous" }}
                  class={`h-8 flex-row items-center gap-2 rounded-[9px] px-2 ${
                    resolvedKey() === "__recent__" && query().trim().length === 0
                      ? "bg-background/80 border-[0.5px] border-foreground/[0.08]"
                      : "border-[0.5px] border-transparent hover:bg-foreground/[0.05]"
                  }`}
                >
                  <Icon name="star" size={13.5} tone="muted" />
                  <Text
                    class={`flex-1 text-[13px] ${
                      resolvedKey() === "__recent__" && query().trim().length === 0
                        ? "font-medium text-foreground"
                        : "font-normal text-foreground/85"
                    }`}
                    style={{ numberOfLines: 1 }}
                  >
                    最近使用
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground">{recent().length}</Text>
                </Button>
                <View class="mx-1.5 my-1 h-[0.5px] bg-foreground/[0.08]" />
              </If>
              <Each of={groups()} key={(g) => g.key}>
                {(g) => {
                  const selected = () => resolvedKey() === g().key && query().trim().length === 0;
                  return (
                    <Button
                      testID={`model-provider-${g().key}`}
                      onPressDown={() => {
                        query.set("");
                        activeKey.set(g().key);
                      }}
                      style={{ borderCurve: "continuous" }}
                      class={`h-8 flex-row items-center gap-2 rounded-[9px] px-2 ${
                        selected()
                          ? "bg-background/80 border-[0.5px] border-foreground/[0.08]"
                          : "border-[0.5px] border-transparent hover:bg-foreground/[0.05]"
                      }`}
                    >
                      <SourceMark provider={g().key} size={14} />
                      <Text
                        class={`flex-1 text-[13px] ${selected() ? "font-medium text-foreground" : "font-normal text-foreground/85"}`}
                        style={{ numberOfLines: 1 }}
                      >
                        {g().label}
                      </Text>
                      <Text class="text-[11.5px] text-muted-foreground">{g().models.length}</Text>
                    </Button>
                  );
                }}
              </Each>
            </Scroll>
          </View>
          <View class="flex-1 min-w-0">
            <View class="h-8 px-3 border-b-[0.5px] border-foreground/[0.07] flex-row items-center justify-between">
              <Text class="text-[12px] font-medium text-muted-foreground">{rightTitle()}</Text>
              <Text class="text-[11.5px] text-muted-foreground">{rightModels().length}</Text>
            </View>
            <Scroll class="flex-1" contentClass="p-1.5 gap-0.5">
              <If when={rightModels().length === 0}>
                <Text class="px-3 py-8 text-center text-[13px] text-muted-foreground">没有匹配的模型</Text>
              </If>
              <Each of={rightModels()} key={(m) => `${resolvedKey()}:${m.provider}:${m.modelId}`}>
                {(m) => (
                  <ModelRow
                    testID={`model-option-${m().modelId}`}
                    provider={m().provider}
                    modelId={m().modelId}
                    label={m().label}
                    checked={isCurrent(m().provider, m().modelId, m().label)}
                    onPress={() => choose(m())}
                  />
                )}
              </Each>
            </Scroll>
          </View>
        </View>
        <EffortRail
          levels={levels()}
          active={activeEffort()}
          onSelect={(lv) => void chooseThinkingLevel(lv)}
        />
        <View class="h-10 border-t-[0.5px] border-foreground/[0.08] px-3 flex-row items-center gap-2">
          <Icon name="search" size={14} tone="muted" />
          <Input
            testID="model-picker-search"
            autoFocus
            value={query()}
            onChange={(e) => query.set(e.value)}
            placeholder="搜索模型或服务商…"
            class="flex-1 text-[13.5px] text-foreground"
          />
        </View>
      </View>
    </NativePopover>
  );
}

function ComposerSurface(props: {
  testID?: string;
  class?: string;
  radius?: number;
  ref?: (ref: ViewRef) => void;
  children?: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      ref={props.ref}
      style={{ ...composerSurfaceStyle, borderRadius: props.radius ?? 22 }}
      class={`${composerSurfaceClass} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

function SendButton(props: { testID: string; enabled: boolean; busy: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel="发送消息"
      disabled={props.busy}
      onPress={props.onPress}
      class={`h-8 w-8 rounded-full items-center justify-center shrink-0 ${
        props.enabled ? "bg-primary active:bg-primary/75" : "bg-foreground/[0.09] opacity-60"
      }`}
    >
      <Icon name="arrow-up" size={20} tone={props.enabled ? "primary-fg" : "fg"} strokeWidth={2.5} />
    </Button>
  );
}

interface ComposerAction {
  id: string;
  label: string;
  icon: string;
  hint?: string;
  run: () => void;
}

const COMPOSER_ACTION_TILES: Record<string, string> = {
  files: "#3b82f6",
  images: "#a855f7",
  computers: "#14b8a6",
  mcp: "#64748b",
};

function ArrowKeys(props: { onMove: (by: number) => void }) {
  cleanup(keymap.bind({ up: () => props.onMove(-1), down: () => props.onMove(1) }, { when: "always" }));
  return null;
}

function ComposerPlusMenu(props: { popupWidth: number; composer: () => ViewRef | undefined }) {
  const open = signal(false);
  const query = signal("");
  const highlighted = signal(0);
  effect(() => {
    void query();
    highlighted.set(0);
  });
  const move = (by: number) => {
    const count = actions().length;
    if (count > 0) highlighted.set((untracked(highlighted) + by + count) % count);
  };

  const mcpCount = () => {
    const raw = settingsCache().apps?.data;
    if (!raw) return 0;
    const arr = Array.isArray(raw) ? raw : ((raw as { connectors?: unknown[] }).connectors ?? []);
    return arr.length;
  };

  const actions = (): ComposerAction[] => {
    const list: ComposerAction[] = [
      { id: "files", label: "文件", icon: "file", run: () => void pickAndUploadFiles() },
      { id: "images", label: "图片", icon: "image", run: () => void pickAndUploadImages() },
      { id: "computers", label: "远程桌面与浏览器", icon: "monitor", run: () => setRightTab("computers") },
      {
        id: "mcp",
        label: "MCP 连接器",
        icon: "plug",
        hint: mcpCount() > 0 ? `${mcpCount()} 个已接入` : "去设置",
        run: () => openSettings("apps"),
      },
    ];
    const q = query().trim().toLowerCase();
    return q ? list.filter((a) => `${a.label} ${a.hint ?? ""}`.toLowerCase().includes(q)) : list;
  };

  const run = (a: ComposerAction) => {
    open.set(false);
    query.set("");
    a.run();
  };

  return (
    <NativePopover
      testID="composer-plus-popover"
      zoom={appZoom()}
      placeAgainst={props.composer}
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        if (!next) query.set("");
      }}
      width={props.popupWidth}
      estimatedHeight={217}
      placement="top"
      align="start"
      offset={10}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativeTooltip text="添加" disabled={open()} testID="tooltip-composer-plus">
          <NativePressButton
            testID="composer-plus-btn"
            active={open()}
            onHover={warmAnchor}
            onPressDown={toggle}
            accessibilityLabel={open() ? "关闭操作菜单" : "添加附件或上下文"}
            class="h-[30px] w-[30px] rounded-full items-center justify-center shrink-0"
          >
            {measure}
            <View
              testID="composer-plus-glyph"
              style={{ transform: open() ? "rotate(45deg)" : "rotate(0deg)", transitionProperty: "transform", transitionDuration: "180ms", transitionTimingFunction: "spring(420, 30)" }}
            >
              <Icon name="plus" size={19} tone="fg" />
            </View>
          </NativePressButton>
        </NativeTooltip>
      )}
    >
      <View testID="composer-plus-popover-body" class="w-full">
        <ArrowKeys onMove={move} />
        <View class="p-1.5">
          <If when={actions().length === 0}>
            <Text class="px-3 py-4 text-[13.5px] text-muted-foreground">没有匹配的操作</Text>
          </If>
          <Each of={actions()} key={(a) => a.id}>
            {(a, index) => (
              <Button
                testID={`composer-action-${a().id}`}
                selected={highlighted() === index()}
                onPress={() => run(a())}
                onMouseMove={() => highlighted.set(index())}
                class={`h-10 flex-row items-center gap-3 rounded-[10px] px-2.5 active:bg-foreground/[0.1] ${
                  highlighted() === index() ? "bg-foreground/[0.07]" : ""
                }`}
              >
                <View
                  class="h-[22px] w-[22px] rounded-[6px] items-center justify-center"
                  style={{ backgroundColor: COMPOSER_ACTION_TILES[a().id] }}
                >
                  <Icon name={a().icon} size={13} tone="primary-fg" />
                </View>
                <Text class="flex-1 text-[14.5px] text-foreground">{a().label}</Text>
                <If when={a().hint}>
                  <Text class="text-[13px] text-muted-foreground">{a().hint}</Text>
                </If>
              </Button>
            )}
          </Each>
        </View>
        <View class="h-11 justify-center border-t border-hairline px-4">
          <Input
            testID="composer-plus-search"
            autoFocus
            value={query()}
            onChange={(e) => query.set(e.value)}
            onSubmit={() => {
              const chosen = actions()[highlighted()];
              if (chosen) run(chosen);
            }}
            submitBehavior="submit"
            placeholder="搜索操作…"
            class="text-[14px] text-foreground"
          />
        </View>
      </View>
    </NativePopover>
  );
}

function WorkerHelpersMenu() {
  const helpers = () => {
    const todo = currentTodo();
    if (!todo) return [];
    return activeTodos().filter((t) => t.sourceTodo === todo.id);
  };
  return (
    <If when={helpers().length > 0}>
      <Button
        style={glassCapsuleStyle}
        onPress={() =>
          openNativeMenu(
            helpers().map((h) => ({
              label: `${h.title} · ${phaseLabel(h.phase)}`,
              onSelect: () => selectView({ kind: "worker", todoId: h.id, projectId: h.projectId }),
            })),
          )
        }
        class={`h-7 px-2.5 flex-row items-center gap-1 active:scale-95 transition-all duration-150 ${
          isMac
            ? "bg-transparent hover:bg-sidebar-accent/45"
            : "border border-glass-border bg-glass-surface"
        }`}
      >
        <Text class="text-[12.5px] font-medium text-muted-foreground">助手 {helpers().length}</Text>
      </Button>
    </If>
  );
}

function ThreadTitleMenu(props: { title: string }) {
  return (
    <Button
      testID="thread-title-trigger"
      onPress={() => {
        const v = activeView();
        const convId = currentConversationId();
        const project = currentProject();
        const todo = currentTodo();
        openNativeMenu([
          {
            label: "刷新对话",
            symbol: "arrow.clockwise",
            onSelect: () => {
              void loadCurrentMessages();
              showToast("已刷新对话");
            },
          },
          v.kind !== "worker"
            ? {
                label: "重试本轮",
                symbol: "arrow.triangle.2.circlepath",
                onSelect: () => void retryActiveChief(),
              }
            : false,
          v.kind === "worker" && todo?.oarSessionId
            ? {
                label: "Ship 交付",
                symbol: "paperplane",
                onSelect: () => void runTodoAction(todo.id, "ship"),
              }
            : false,
          v.kind === "worker" && todo
            ? {
                label: "归档任务",
                symbol: "archivebox",
                onSelect: () => void runTodoAction(todo.id, "archive"),
              }
            : false,
          convId || todo?.oarSessionId
            ? {
                label: "复制会话 ID",
                symbol: "doc.on.doc",
                onSelect: () => {
                  void Clipboard.writeText(todo?.oarSessionId ?? convId ?? "");
                  showToast("已复制会话 ID");
                },
              }
            : false,
          project
            ? {
                label: "打开所属项目",
                symbol: "folder",
                onSelect: () => selectView({ kind: "project", projectId: project.id }),
              }
            : false,
        ]);
      }}
      class="h-7 min-w-0 shrink rounded-lg px-2 flex-row items-center gap-1.5 hover:bg-sidebar-accent active:bg-foreground/15 transition-colors duration-100"
    >
      <Text class="min-w-0 shrink text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
        {props.title}
      </Text>
      <Icon name="chevron-down" size={11.5} tone="muted" />
    </Button>
  );
}

function AttachmentImage(props: { image: MessageImage }) {
  const src = signal<string | null>(null);
  const failed = signal(false);
  effect(() => {
    const host = hostConfig();
    const image = props.image;
    if (!host) return;
    let live = true;
    fetchAttachmentDataUri(host, image.attachmentId, image.mime)
      .then((uri) => live && src.set(uri))
      .catch(() => live && failed.set(true));
    cleanup(() => {
      live = false;
    });
  });
  return (
    <View
      testID={`message-image-${props.image.attachmentId}`}
      class="h-[180px] w-[260px] overflow-hidden rounded-[14px] border border-hairline bg-muted/40 items-center justify-center"
    >
      <If when={src()}>
        {(uri) => <Image src={uri()} accessibilityLabel={props.image.label} style={{ width: 260, height: 180, objectFit: "contain" }} />}
      </If>
      <If when={!src()}>
        <Text class="text-[12.5px] text-muted-foreground">{failed() ? `无法加载 ${props.image.label}` : "正在加载图片…"}</Text>
      </If>
    </View>
  );
}

function UserBubble(props: { text: string }) {
  const parts = () => splitMessageAttachments(props.text);
  return (
    <View class="items-end gap-1.5 max-w-[76%]">
      <If when={parts().images.length > 0}>
        <View class="flex-row flex-wrap justify-end gap-1.5">
          <Each of={parts().images} key={(img) => img.attachmentId}>
            {(img) => <AttachmentImage image={img()} />}
          </Each>
        </View>
      </If>
      <If when={parts().text.length > 0 || parts().images.length === 0}>
        <View testID="user-bubble" class="rounded-[20px] bg-bubble-user px-4 py-2.5">
          <Text class="text-[15px] text-bubble-user-foreground leading-[24px]">{parts().text || "(空消息)"}</Text>
        </View>
      </If>
    </View>
  );
}

let composerInputRef: InputRef | undefined;

export function focusComposer() {
  composerInputRef?.focus();
}

export function ConversationPane() {
  const paneWidth = signal(640);
  const composerHeight = signal(68);
  const narrow = () => paneWidth() < 520;
  const draft = signal("");
  const composerWidth = signal(720);
  let composerBarRef: ViewRef | undefined;
  const switchMarksAfter = (visibleId: string | null) => {
    const key = viewKeyOf(activeView());
    const all = messages();
    const anchorOf = (afterId: string | null) => {
      const end = afterId === null ? -1 : all.findIndex((m) => m.id === afterId);
      for (let i = end; i >= 0; i--) if (!isPureSystemNoise(all[i])) return all[i].id;
      return null;
    };
    return modelSwitchMarks().filter((m) => m.viewKey === key && anchorOf(m.afterMessageId) === visibleId);
  };
  const composerPlaceholder = () => (narrow() ? "发送消息…" : "发送消息，@ 提及工具或 / 输入命令…");
  const composerExpanded = () =>
    composerNeedsTwoRows({
      draft: draft(),
      placeholder: composerPlaceholder(),
      composerWidth: composerWidth(),
      controlsWidth: narrow() ? 230 : 340,
      attachments: pendingAttachments().length,
    });
  let scrollRef: ScrollRef | undefined;

  const selComment = signal("");
  const commentTarget = signal<{ text: string; pageBounds?: Bounds } | null>(null);
  effect(() => {
    const sel = selectionQuote();
    if (sel) {
      commentTarget.set(sel);
      cleanup(
        keymap.bind(
          "mod+c",
          () => {
            if (untracked(selComment).length === 0) void Clipboard.writeText(sel.text);
          },
          { when: "always", passThrough: true },
        ),
      );
      return;
    }
    if (untracked(selComment).trim().length === 0) commentTarget.set(null);
  });
  const stageMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  let prevViewKey = "";
  let prevTailCount = 0;

  const isRunningNow = () =>
    Boolean(activeRun()) || liveStreamText().length > 0 || liveStreamThinking().length > 0;

  effect(() => {
    const v = activeView();
    const key =
      v.kind === "coordinator" ? "coord" : v.kind === "project" ? `p:${v.projectId}` : `w:${v.todoId}`;
    if (key === prevViewKey) return;
    prevViewKey = key;
    prevTailCount = 0;
    void stageMotion.play({
      duration: 180,
      easing: Easing.out(Easing.cubic),
      keyframes: { opacity: [0.35, 1], translateY: [5, 0] },
    });
  });

  effect(() => {
    const count = messages().length + oarRecords().length + modelSwitchMarks().length;
    const streaming = liveStreamText().length;
    if (count === 0 && streaming === 0) return;
    const isInitial = prevTailCount === 0;
    prevTailCount = count + streaming;
    setTimeout(() => {
      try {
        scrollRef?.scrollToEnd({ animated: !isInitial });
      } catch {
      }
    }, 60);
  });

  const headerTitle = () => {
    const v = activeView();
    if (v.kind === "coordinator") return "Coordinator";
    if (v.kind === "project") return currentProject()?.name ?? "项目总管";
    return currentTodo()?.title ?? "Worker";
  };

  const contextInfo = () =>
    bootstrapData()?.coordinatorChief?.chief?.context ?? bootstrapData()?.chief?.context ?? null;

  const visibleMessages = () => messages().filter((m) => !isPureSystemNoise(m));
  const groupedOar = () => groupOarRecords(oarRecords());
  const isOarView = () => activeView().kind === "worker" && Boolean(currentTodo()?.oarSessionId);
  const canSend = () =>
    draft().trim().length > 0 ||
    pendingAttachments().some((a) => !a.uploading && !a.error && Boolean(a.token));

  const sendDraft = async () => {
    if (!canSend() || sendingMessage()) return;
    const quote = quotedSnippet();
    const body = quote ? `> ${quote.text.replace(/\n/g, "\n> ")}\n\n${draft()}` : draft();
    const ok = await submitMessage(body);
    if (ok) {
      draft.set("");
      quotedSnippet.set(null);
    }
  };

  const sendSelectionComment = async () => {
    const target = commentTarget();
    const note = selComment().trim();
    if (!target || !note || sendingMessage()) return;
    const ok = await submitMessage(`> ${target.text.replace(/\n/g, "\n> ")}\n\n${note}`);
    if (ok) {
      selComment.set("");
      commentTarget.set(null);
      selectionQuote.set(null);
    }
  };

  return (
    <View testID="conversation-pane" class="flex-1 bg-background overflow-hidden" onLayout={(e) => paneWidth.set(e.bounds.size.width)}>
      <TitleBar class="h-[52px] w-full">
        <View class="flex-1 flex-row items-center justify-between gap-2 px-3">
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <If when={!sidebarOpen()}><View class="w-[84px] shrink-0" /></If>
            <ThreadTitleMenu title={headerTitle()} />
            <If when={activeView().kind === "worker" && currentTodo()}>
              <StatusBadge
                label={phaseLabel(currentTodo()?.phase)}
                tone={phaseTone(currentTodo()?.phase)}
              />
            </If>
            <If when={activeView().kind === "project" && currentProject()?.baseBranch}>
              <StatusBadge label={currentProject()?.baseBranch ?? ""} tone="neutral" />
            </If>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <If when={activeView().kind === "worker" && currentTodo()?.hasChanges}>
              <Button
                style={glassCapsuleStyle}
                onPress={() => {
                  const id = currentTodo()?.id;
                  if (id) void runTodoAction(id, "ship");
                }}
                class="h-7 px-2.5 items-center justify-center hover:bg-sidebar-accent/45"
              >
                <Text class="text-[12.5px] font-medium text-foreground">Ship</Text>
              </Button>
            </If>
            <If when={activeView().kind === "worker" && currentTodo()}>
              <WorkerHelpersMenu />
            </If>
            <If when={!rightOpen()}><View class="w-9 shrink-0" /></If>
          </View>
        </View>
      </TitleBar>

      <Scroll
        testID="conversation-scroll"
        ref={(ref) => {
          scrollRef = ref;
        }}
        class="flex-1"
        contentClass="w-full max-w-[880px] self-center px-10 pt-6 pb-5 gap-7"
        style={{ ...stageMotion.style, maskImage: TOP_EDGE_FADE }}
      >
        <If when={connectionState() === "loading" && !bootstrapData()}>
          <View class="rounded-xl border border-hairline bg-card/80 p-4 gap-1">
            <Text class="text-[14px] font-medium text-foreground">正在连接 Cairn 服务端…</Text>
            <Text class="text-[13px] text-muted-foreground">读取本机配对配置并拉取真实会话与任务。</Text>
          </View>
        </If>

        <If when={connectionState() === "error"}>
          <View class="rounded-xl border border-status-error/25 bg-status-error-soft p-4 gap-1.5">
            <Text class="text-[14px] font-semibold text-status-error">
              {bootstrapData() ? "连不上服务端，正在显示上次同步的内容" : "连接失败"}
            </Text>
            <Text class="text-[13px] text-foreground">{connectionError()}</Text>
          </View>
        </If>

        <If when={isOarView()}>
          <If when={oarLoading()}>
            <Text class="text-[13px] text-muted-foreground">正在加载任务执行记录…</Text>
          </If>
          <If when={oarError()}>
            <View class="rounded-xl border border-hairline bg-status-waiting-soft p-3">
              <Text class="text-[13px] text-status-waiting">任务记录加载失败：{oarError()}</Text>
            </View>
          </If>
          <View
            selectable
            onSelectionChange={(e) => {
              if (e.dragging) return;
              const t = e.text.trim();
              selectionQuote.set(t.length > 0 ? { text: t, pageBounds: e.pageBounds } : null);
            }}
            class="gap-4"
          >
            <Each of={groupedOar()} key={(item) => item.key}>
              {(item) => <OarRecordRow item={item()} />}
            </Each>
            <OutputsSummaryCard items={artifacts()} />
          </View>
        </If>

        <If
          when={
            activeView().kind === "worker" &&
            !currentTodo()?.oarSessionId &&
            !currentConversationId() &&
            currentTodo()
          }
        >
          <View class="rounded-xl border border-hairline bg-card/80 p-4 gap-2">
            <Text class="text-[14.5px] font-semibold text-foreground">{currentTodo()?.title}</Text>
            <Text class="text-[13.5px] text-muted-foreground">
              {currentTodo()?.request ?? currentTodo()?.spec ?? "此任务尚未生成会话日志。"}
            </Text>
          </View>
        </If>

        <If when={!isOarView()}>
          <If when={messagesLoading()}>
            <Text class="text-[13px] text-muted-foreground">正在加载对话记录…</Text>
          </If>

          <If when={messagesError()}>
            <View class="rounded-xl border border-hairline bg-status-waiting-soft p-3">
              <Text class="text-[13px] text-status-waiting">消息加载失败：{messagesError()}</Text>
            </View>
          </If>

          <If
            when={
              !messagesLoading() && visibleMessages().length === 0 && connectionState() === "connected"
            }
          >
            <View class="py-12 gap-3.5">
              <Text class="text-[20px] font-semibold text-foreground">
                {activeView().kind === "project"
                  ? `准备处理 ${currentProject()?.name ?? "该项目"}`
                  : "你好，今天想推进什么？"}
              </Text>
              <View class="flex-row flex-wrap gap-2">
                <Each of={["梳理今日待办", "检查在线执行机状态", "总结最近任务进展"]}>
                  {(prompt) => (
                    <Button
                      onPress={() => draft.set(prompt())}
                      class="h-8 rounded-lg border border-glass-border bg-glass-pill px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
                    >
                      <Text class="text-[13.5px] text-foreground">{prompt()}</Text>
                    </Button>
                  )}
                </Each>
              </View>
            </View>
          </If>

          <View
            selectable
            onSelectionChange={(e) => {
              if (e.dragging) return;
              const t = e.text.trim();
              selectionQuote.set(t.length > 0 ? { text: t, pageBounds: e.pageBounds } : null);
            }}
            selectionMenu={[
              {
                label: "引用追问",
                symbol: "quote.bubble",
                onSelect: () => {
                  const s = selectionQuote();
                  if (s) {
                    selectionQuote.set(null);
                    quotedSnippet.set({ msgId: "menu", text: s.text });
                    focusComposer();
                  }
                },
              },
            ]}
            class="gap-5"
          >
            <Each of={switchMarksAfter(null)} key={(m) => m.id}>
              {(mark) => <ModelSwitchDivider mark={mark()} />}
            </Each>
            <Each of={visibleMessages()} key={(m) => m.id}>
              {(msg) => {
                const isUser = () => msg().role === "user";
                const text = () => extractMessageText(msg().content);
                const workSteps = () => extractMessageWorkSteps(msg());
                const qBlock = () => extractQuestionBlock(msg());
                return (
                  <View class="gap-5">
                  <View class={isUser() ? "items-end" : "items-start gap-2"}>
                    <If when={isUser()}>
                      <UserBubble text={text()} />
                    </If>
                    <If when={!isUser() && workSteps().length > 0}>
                      <WorkTraceDisclosure testID="chief-work-group" steps={workSteps()} />
                    </If>
                    <If when={!isUser() ? qBlock() : null}>
                      {(qb) => (
                        <View class="w-full max-w-[620px] rounded-xl border border-hairline bg-card/85 p-3.5 gap-2">
                          <Text class="text-[14.5px] font-semibold text-foreground">{qb().question}</Text>
                          <Each of={qb().options} key={(o) => o.label}>
                            {(opt, idx) => (
                              <Button
                                onPress={() => {
                                  const rid =
                                    msg().content && typeof msg().content === "object"
                                      ? ((msg().content as Record<string, unknown>).requestId as
                                          | string
                                          | undefined)
                                      : undefined;
                                  if (rid) {
                                    void answerQuestion(rid, { [qb().question]: opt().label });
                                  } else {
                                    void submitMessage(opt().label);
                                  }
                                }}
                                class="flex-row items-center gap-2.5 rounded-lg border border-hairline bg-background px-3 py-2 hover:bg-muted active:scale-[0.99] transition-all duration-150"
                              >
                                <View class="h-5 w-5 rounded bg-muted items-center justify-center">
                                  <Text class="text-[12px] font-semibold text-muted-foreground">
                                    {idx() + 1}
                                  </Text>
                                </View>
                                <View class="flex-1">
                                  <Text class="text-[14px] font-medium text-foreground">
                                    {opt().label}
                                  </Text>
                                  <If when={opt().description}>
                                    <Text class="text-[12.5px] text-muted-foreground">
                                      {opt().description}
                                    </Text>
                                  </If>
                                </View>
                                <If when={opt().recommended}>
                                  <StatusBadge label="推荐" tone="accent" />
                                </If>
                              </Button>
                            )}
                          </Each>
                        </View>
                      )}
                    </If>
                    <If when={!isUser() && !qBlock() && text().length > 0}>
                      <View
                        testID="assistant-bubble"
                        class="max-w-full pr-6"
                        onContextMenu={(e) =>
                          openNativeMenu(
                            [
                              {
                                label: "复制全文",
                                symbol: "doc.on.doc",
                                onSelect: () => {
                                  void Clipboard.writeText(text());
                                  showToast("已复制内容");
                                },
                              },
                              {
                                label: "引用追问",
                                symbol: "quote.bubble",
                                onSelect: () =>
                                  {
                                  quotedSnippet.set({ msgId: msg().id, text: text().slice(0, 200) });
                                  focusComposer();
                                },
                              },
                            ],
                            e.pagePosition,
                          )
                        }
                      >
                        <If when={hasComplexMarkdown(text())}>
                          <TextView
                            markdown={text()}
                            links="open"
                            selectable
                            contextMenu={[...TEXTVIEW_MENU]}
                            onContextMenuSelect={(e) => {
                              if (e.id === "quote")
                                quotedSnippet.set({ msgId: msg().id, text: text().slice(0, 200) });
                            }}
                            class="text-[15px] text-foreground leading-[24px]"
                          />
                        </If>
                        <If when={!hasComplexMarkdown(text())}>
                          <Text class="text-[15px] text-foreground leading-[24px]">{text()}</Text>
                        </If>
                      </View>
                    </If>
                  </View>
                  <Each of={switchMarksAfter(msg().id)} key={(m) => m.id}>
                    {(mark) => <ModelSwitchDivider mark={mark()} />}
                  </Each>
                  </View>
                );
              }}
            </Each>

            <If when={liveStreamThinking().length > 0 || liveStreamText().length > 0}>
              <View testID="assistant-streaming" class="w-full max-w-[740px] gap-1.5">
                <If when={liveStreamThinking().length > 0}>
                  <Text class="text-[13.5px] text-muted-foreground" style={{ numberOfLines: 2 }}>
                    {liveStreamThinking()}
                  </Text>
                </If>
                <If when={liveStreamText().length > 0}>
                  <TextView
                    markdown={liveStreamText()}
                    links="open"
                    selectable
                    options={{ streaming: true }}
                    class="text-[16px] text-foreground leading-[25px]"
                  />
                </If>
              </View>
            </If>
          </View>
        </If>

        <View style={{ height: composerHeight() + 20 }} />
      </Scroll>

      <If when={commentTarget()?.pageBounds ? commentTarget() : null}>
        {(sel) => (
          <Overlay anchor={sel().pageBounds} placement="top" offset={6} onCancel={() => {
            selComment.set("");
            commentTarget.set(null);
          }}>
            <View
              testID="selection-comment"
              class="h-11 w-[380px] rounded-full border border-border bg-popover shadow-lg flex-row items-center gap-2 pl-4 pr-1.5"
            >
              <Input
                testID="selection-comment-input"
                autoFocus
                value={selComment()}
                onChange={(e) => selComment.set(e.value)}
                placeholder="针对选中内容追问…"
                submitBehavior="submit"
                onSubmit={() => void sendSelectionComment()}
                class="flex-1 text-[14px] text-foreground"
              />
              <SendButton
                testID="selection-comment-send"
                enabled={selComment().trim().length > 0}
                busy={sendingMessage()}
                onPress={() => void sendSelectionComment()}
              />
            </View>
          </Overlay>
        )}
      </If>

      <View
        onLayout={(e) => composerHeight.set(e.bounds.size.height)}
        style={{ position: "absolute", bottom: 0, left: 0, right: 0, pointerEvents: "box-none" }}
        class={`bg-background pb-3 pt-2 gap-2 ${narrow() ? "px-2.5" : "px-4"}`}
      >
        <If when={quotedSnippet()}>
          {(q) => (
            <View
              testID="composer-quote"
              class="mx-1 h-8 flex-row items-center gap-2 rounded-[10px] border border-hairline bg-card/85 pl-2.5 pr-1"
            >
              <Icon name="quote" size={12.5} tone="muted" />
              <Text class="flex-1 text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {q().text}
              </Text>
              <Button
                testID="composer-quote-clear"
                accessibilityLabel="取消引用"
                onPress={() => quotedSnippet.set(null)}
                class="h-6 w-6 rounded-full items-center justify-center hover:bg-sidebar-accent active:bg-foreground/15"
              >
                <Icon name="close" size={13} tone="muted" />
              </Button>
            </View>
          )}
        </If>
        <If when={pendingAttachments().length > 0}>
          <View class="flex-row flex-wrap gap-1.5 px-1">
            <Each of={pendingAttachments()} key={(a) => a.id}>
              {(att) => (
                <View class="h-7 rounded-full border border-hairline bg-card/85 pl-2.5 pr-1 flex-row items-center gap-1.5">
                  <Icon
                    name={att().mimeType.startsWith("image/") ? "image" : "paperclip"}
                    size={14}
                    tone={att().error ? "error" : "muted"}
                  />
                  <Text
                    class={`text-[12.5px] max-w-[160px] ${
                      att().error ? "text-status-error" : "text-foreground"
                    }`}
                    style={{ numberOfLines: 1 }}
                  >
                    {att().fileName}
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground">
                    {att().uploading ? "上传中…" : att().error ? "失败" : formatBytes(att().sizeBytes)}
                  </Text>
                  <Button
                    accessibilityLabel={`移除 ${att().fileName}`}
                    onPress={() => removePendingAttachment(att().id)}
                    class="h-5 w-5 rounded-full items-center justify-center hover:bg-muted"
                  >
                    <Icon name="close" size={12} tone="muted" />
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>

        <View
          class="w-full max-w-[820px] self-center"
          onLayout={(e) => composerWidth.set(e.bounds.size.width)}
        >
          <ComposerSurface
            testID="composer-bar"
            ref={(r) => {
              composerBarRef = r;
            }}
            radius={composerExpanded() ? 22 : 999}
            class={composerExpanded() ? "px-2 pt-1.5 pb-2 gap-1" : "h-[46px] flex-row items-center gap-1 px-2"}
          >
            <If when={!composerExpanded()}>
              <ComposerPlusMenu popupWidth={composerWidth()} composer={() => composerBarRef} />
            </If>
            <Input
              testID="composer-input"
              ref={(ref) => {
                composerInputRef = ref;
              }}
              value={draft()}
              onChange={(e) => draft.set(e.value)}
              placeholder={composerPlaceholder()}
              multiline
              submitBehavior="submit"
              onSubmit={() => void sendDraft()}
              class={
                composerExpanded()
                  ? "min-h-[40px] max-h-[220px] px-2.5 pt-2 text-[15px] leading-[22px] text-foreground"
                  : "flex-1 min-w-0 px-1.5 text-[15px] leading-[22px] text-foreground"
              }
            />
            <View class={`flex-row items-center gap-0.5 ${composerExpanded() ? "" : "shrink-0"}`}>
              <If when={composerExpanded()}>
                <ComposerPlusMenu popupWidth={composerWidth()} composer={() => composerBarRef} />
                <View class="flex-1" />
              </If>
              <ModelPickerPopover compact={narrow()} />
              <ContextRing context={contextInfo()} zoom={appZoom()} />
              <If when={isRunningNow() && !canSend()}>
                <Button
                  testID="composer-stop-btn"
                  accessibilityLabel="停止运行"
                  onPress={() => void stopActiveRun()}
                  class="h-8 w-8 rounded-full bg-foreground items-center justify-center shrink-0 active:opacity-70"
                >
                  <View class="h-2.5 w-2.5 rounded-[2px] bg-background" />
                </Button>
              </If>
              <If when={!isRunningNow() || canSend()}>
                <SendButton testID="composer-send-btn" enabled={canSend()} busy={sendingMessage()} onPress={() => void sendDraft()} />
              </If>
            </View>
          </ComposerSurface>
        </View>
      </View>
    </View>
  );
}
