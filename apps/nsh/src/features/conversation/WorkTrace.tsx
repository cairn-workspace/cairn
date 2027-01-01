import { cleanup, computed, createAnimatedValue, Easing, effect, reduceMotion, signal, Text, untracked, View, type JSX } from "nsh";
import { animateLayout } from "../../lib/animate-layout";
import { holdTraceScroll } from "../../lib/trace-scroll-hold";
import { Button, Collapsible } from "nsh/base";
import { type ShellToken, shellTokens } from "../../lib/shell-tokens";
import { groupTitle, longStepDuration, stepDuration, stepLine, thoughtTitle, TRACE_TEXT, toolTitle, turnTitle } from "../../lib/trace-text";
import { stepImagePath, stepMark, type TraceItem, WORKSPACE_CHECKOUT_STEP_TITLE, type WorkStep } from "../../lib/work-trace";
import { cachedFullStep, loadFullStepRecords, stepInputText, stepTruncationSummary } from "../../lib/step-full-text";
import { currentTodo, hostConfig, openAttachment, selfMachineId, traceLocale } from "../../store/app-store";
import { CopyButton } from "../../ui/copy-button";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { Appear } from "../../ui/appear";
import { FoldChevron } from "../../ui/fold-chevron";
import { Icon } from "../../ui/icons";
import { openImageContextMenu } from "../../ui/image-menu";
import { ShimmerText } from "../../ui/loading";
import { INTERACTION_CURSOR, READING } from "../../ui/surface-tokens";
import { LoadedImage } from "../../ui/loaded-image";
import {
  deriveWorkTraceDisclosure,
  INITIAL_WORK_TRACE_UI_STATE,
  isSingleQuietStep,
  partitionSettledSteps,
  isWorkTraceRowOpen,
  reactivateWorkTrace,
  readWorkTraceSessionState,
  settleWorkTrace,
  setWorkTraceRowOpen,
  shouldAnimateWorkTraceSettle,
  toggleWorkTraceTurn,
  writeWorkTraceSessionState,
} from "../../lib/work-trace-disclosure";
import { MEASURE, TYPE } from "../../ui/typography-tokens";
import { imageFileNameOf, localImage } from "../../lib/message-attachments";
import { isRememberedStep } from "../../lib/remembered-memory";
import { RememberedStepRow } from "./RememberedStepRow";
import { withoutMarks } from "../../../../../packages/shared/src/protocol/reply-mark";
import { MarkdownBody } from "../../ui/markdown";
import { FindableText, REPLY_MARKDOWN } from "./ConversationFind";
import { StepExpandCard } from "./StepExpandCard";

export const traceText = () => TRACE_TEXT[traceLocale()];

function TraceDisclosure(props: {
  testID: string;
  open: boolean;
  toggle: () => void;
  hideTrigger?: boolean;
  reveal?: boolean;
  fadeTrigger?: boolean;
  level: "turn" | "row";
  fixed?: boolean;
  content: JSX.Element;
  children: JSX.Element;
}) {
  const opacity = createAnimatedValue(props.open ? 1 : 0);
  const useReveal = () => props.reveal ?? true;
  effect(() => {
    const open = props.open;
    if (reduceMotion() || props.hideTrigger || !useReveal()) {
      opacity.set(open ? 1 : 0);
      return;
    }
    void opacity.timing(open ? 1 : 0, {
      duration: open ? 200 : 180,
      delay: open ? 40 : 0,
      easing: Easing.out(Easing.cubic),
    });
  });
  return (
    <Collapsible
      class="w-full"
      open={props.open}
      reveal={useReveal()}
      content={
        <View style={{ opacity }} class={props.hideTrigger ? "min-w-0" : props.level === "turn" ? "min-w-0 pt-2" : "min-w-0 pb-2 pt-2"}>
          {props.content}
        </View>
      }
    >
      <If when={!props.hideTrigger}>
        <Appear fresh={props.fadeTrigger ?? false}>
          <Button
            testID={props.testID}
            accessibilityState={{ expanded: props.open }}
            disabled={props.fixed}
            onPress={() => {
              holdTraceScroll();
              props.toggle();
            }}
            style={{ userSelect: "none" }}
            class={`group self-start max-w-full flex-row items-center ${
              props.level === "turn"
                ? "-mx-2 gap-1 rounded-[7px] px-2 py-2 hover:bg-foreground/[0.055] active:bg-foreground/[0.12]"
                : "-mx-2 gap-2 px-2 py-2"
            }`}
          >
            {props.children}
            <If when={!props.fixed}>
              <View
                testID={`${props.testID}-chevron`}
                class={`${props.level === "turn" ? "" : "-ml-1"} transition-opacity duration-150 ${
                  props.open
                    ? "opacity-100"
                    : props.level === "turn"
                      ? "opacity-55 group-hover:opacity-100 group-focus-visible:opacity-100"
                      : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                }`}
              >
                <FoldChevron open={props.open} ms={150} />
              </View>
            </If>
          </Button>
        </Appear>
      </If>
    </Collapsible>
  );
}

const ROW_LABEL = `${TYPE.trace} text-muted-foreground transition-colors duration-150 group-hover:text-foreground`;

function ThoughtRow(props: { step: WorkStep; initialOpen?: boolean; onToggle?: (rowKey: string, open: boolean) => void }) {
  const open = signal(props.initialOpen ?? false);
  const s = () => props.step;
  const words = () => s().detail.trim();
  return (
    <TraceDisclosure
      testID="work-thought-row"
      open={open()}
      level="row"
      fixed={words() === ""}
      toggle={() => {
        open.update((v) => !v);
        props.onToggle?.(s().key, open());
      }}
      content={
        <View testID="work-thought-text" class="flex-row min-w-0">
          <View class="ml-2 w-0.5 shrink-0 rounded-[1px] bg-foreground/[0.08]" />
          <MarkdownBody
            compact
            markdown={withoutMarks(words())}
            options={{ streaming: s().underway === true }}
            class="ml-4 mr-4 min-w-0 flex-1 text-[13px] text-muted-foreground leading-[20px]"
          />
        </View>
      }
    >
      <If when={s().underway}>
        <ShimmerText testID="work-thinking" class={`${TYPE.trace} text-muted-foreground`} style={{ numberOfLines: 1 }}>
          {thoughtTitle(s(), traceLocale())}
        </ShimmerText>
      </If>
      <If when={!s().underway}>
        <Text class={`shrink ${words() ? ROW_LABEL : `${TYPE.trace} text-muted-foreground`}`} style={{ numberOfLines: 1 }}>
          {thoughtTitle(s(), traceLocale())}
        </Text>
      </If>
    </TraceDisclosure>
  );
}

const preview = (text: string) => text.split("\n").slice(0, 12).join("\n").slice(0, 900);

const SHELL_TONE: Record<ShellToken["kind"], string> = {
  program: "font-medium text-foreground",
  argument: "text-foreground/70",
  operator: "text-muted-foreground",
  space: "",
};
const MAX_COLORED_COMMAND = 4000;

function ShellCommand(props: { command: string; cwd?: string }) {
  const colored = () => props.command.length <= MAX_COLORED_COMMAND;
  return (
    <View class="flex-1 min-w-0">
      <If when={Boolean(props.cwd)}>
        <Text class="text-[13px] font-mono text-muted-foreground leading-[20px]">{props.cwd}</Text>
      </If>
      <View class="flex-row gap-1.5">
        <Text class="text-[13px] font-mono text-muted-foreground leading-[20px]">$</Text>
        <Text class="flex-1 text-[13px] font-mono text-foreground leading-[20px]">
          <If when={colored()}>
            <Each of={shellTokens(props.command)}>
              {(token) => <Text class={SHELL_TONE[token().kind]}>{token().text}</Text>}
            </Each>
          </If>
          <If when={!colored()}>{props.command}</If>
        </Text>
      </View>
    </View>
  );
}

function StepFailure(props: { exitCode?: number }) {
  return (
    <View class="flex-row items-center gap-1 shrink-0">
      <Icon name="close" size={12} tone="muted" />
      <Text class="text-[13px] text-muted-foreground">
        {props.exitCode === undefined ? traceText().failure : `${traceText().failure} · ${traceText().exitCode(props.exitCode)}`}
      </Text>
    </View>
  );
}

function StepCard(props: { step: WorkStep; running: boolean }) {
  const expanded = signal(false);
  const loadedEntry = signal<{ key: string; step: WorkStep } | null>(null);
  const loadAction = useFallibleAction({ resetOn: () => props.step.key });
  const s = () => {
    const entry = loadedEntry();
    if (entry && entry.key === props.step.key) return entry.step;
    return cachedFullStep(props.step) ?? props.step;
  };
  const shell = () => s().tool === "run";
  const input = () => stepInputText(s());
  const output = () => s().detail || (props.running ? traceText().waitingOutput : "");
  const long = () => [output(), input()].some((text) => preview(text) !== text);
  const shown = (text: string) => (expanded() ? text : preview(text));
  const truncation = () => stepTruncationSummary(s(), shown(input()), shown(output()));
  const failed = () => s().status === "failed";
  const ensureFullStep = async (expandAfter: boolean): Promise<WorkStep> => {
    const current = s();
    if (!current.truncatedRecords?.length) return current;
    const host = hostConfig();
    if (!host) {
      loadAction.setError(traceText().loadFullFailed);
      return current;
    }
    let resolved = current;
    await loadAction.run(
      async () => {
        const full = await loadFullStepRecords(host, current);
        loadedEntry.set({ key: props.step.key, step: full });
        resolved = full;
        if (expandAfter) {
          holdTraceScroll();
          animateLayout("ease");
          expanded.set(true);
        }
      },
      { fallbackError: traceText().loadFullFailed },
    );
    return resolved;
  };
  const copyInputText = async () => {
    const full = await ensureFullStep(false);
    return full.copyInput ?? stepInputText(full);
  };
  const copyOutputText = async () => {
    const full = await ensureFullStep(false);
    return full.detail;
  };
  return (
    <StepExpandCard testID="work-tool-card">
      <If when={Boolean(s().fullToolName)}>
        <Text testID="work-tool-full-name" class="px-2 pt-0.5 font-mono text-[12px] text-muted-foreground/70" style={{ numberOfLines: 1 }}>
          {s().fullToolName}
        </Text>
      </If>
      <If when={Boolean(input())}>
        <View class="group flex-row items-start gap-2 rounded-md bg-background/55 pl-3 pr-1.5 py-1.5">
          <View class="flex-1 min-w-0 py-0.5">
            <If when={shell()}>
              <ShellCommand command={shown(input())} cwd={s().cwd} />
            </If>
            <If when={!shell()}>
              <Text class={`text-foreground leading-[20px] text-[13px] ${s().icon === "message" || s().tool === "dispatchTask" ? "" : "font-mono"}`}>
                {shown(input())}
              </Text>
            </If>
          </View>
          <CopyButton
            testID="copy-step-input"
            text={copyInputText}
            label={traceText().copyInput}
            copiedLabel={traceText().copied}
            revealOnHover
          />
        </View>
      </If>
      <If when={failed()}>
        <View class="px-2">
          <StepFailure exitCode={s().exitCode} />
        </View>
      </If>
      <If when={Boolean(output()) || (!input() && !failed())}>
        <View class="group flex-row items-start gap-2 px-2 py-1">
          <Text testID="work-step-output" class="flex-1 min-w-0 text-[13px] font-mono text-muted-foreground leading-[20px]">
            {shown(output()) || traceText().noOutput}
          </Text>
          <If when={Boolean(s().detail)}>
            <CopyButton
              testID="copy-step-output"
              text={copyOutputText}
              label={traceText().copyOutput}
              copiedLabel={traceText().copied}
              revealOnHover
            />
          </If>
        </View>
      </If>
      <If when={truncation()}>
        {(info) => (
          <View testID="work-step-truncation" class="flex-row items-center justify-between gap-2 rounded-md bg-background/55 px-2.5 py-1.5">
            <Text testID="work-step-truncation-label" class="flex-1 text-[12px] text-muted-foreground">
              {info().originalChars > 0
                ? traceText().truncatedChars(info().shownChars, info().originalChars)
                : traceText().truncatedUnknown}
            </Text>
            <Button
              testID="load-full-step"
              disabled={loadAction.pending()}
              onPress={() => void ensureFullStep(true)}
              class="shrink-0 rounded-md px-2 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
            >
              <Text class="text-[12px] font-medium text-foreground">
                {loadAction.pending() ? traceText().loadingFull : traceText().loadFull}
              </Text>
            </Button>
          </View>
        )}
      </If>
      <InlineErrorSlot
        testID="work-step-load-error"
        compact
        message={loadAction.error()}
        onRetry={() => void ensureFullStep(true)}
        onDismiss={loadAction.clearError}
      />
      <If when={!props.running && Boolean(stepDuration(s().durationMs, traceLocale()))}>
        <Text testID="work-tool-exact-duration" class="px-2 pb-1 text-[12px] text-muted-foreground/70" style={{ fontVariant: ["tabular-nums"] }}>
          {traceText().workedFor(stepDuration(s().durationMs, traceLocale()))}
        </Text>
      </If>
      <If when={long()}>
        <Button
          onPress={() => {
            holdTraceScroll();
            animateLayout("ease");
            expanded.update((v) => !v);
          }}
          class="items-center py-1 rounded-md hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
        >
          <Text class="text-[12px] text-muted-foreground">{expanded() ? traceText().collapse : traceText().expand}</Text>
        </Button>
      </If>
    </StepExpandCard>
  );
}

function ToolStepRow(props: { step: WorkStep; active: boolean; initialOpen?: boolean; onToggle?: (rowKey: string, open: boolean) => void }) {
  const open = signal(props.initialOpen ?? false);
  const s = () => props.step;
  const isCheckout = () => s().title === WORKSPACE_CHECKOUT_STEP_TITLE;
  const running = () => props.active && s().status === "running";
  return (
    <TraceDisclosure
      testID="work-tool-row"
      level="row"
      open={open()}
      toggle={() => {
        open.update((v) => !v);
        props.onToggle?.(s().key, open());
      }}
      content={<StepCard step={s()} running={running()} />}
    >
      <If when={Boolean(s().description)}>
        <Text testID="work-tool-description" class={`shrink ${ROW_LABEL}`} style={{ numberOfLines: 1 }}>
          {s().description}
        </Text>
      </If>
      <If when={!s().description}>
        <Text class={`shrink-0 ${ROW_LABEL}`}>
          {isCheckout()
            ? traceText().workingDirCreated
            : running() && s().tool === "run"
              ? traceText().runningOne
              : s().status === "stopped"
                ? traceText().stopped
                : toolTitle(s(), traceLocale())}
        </Text>
        <If when={Boolean(s().command)}>
          <Text class="font-mono text-[13px] text-muted-foreground/70 shrink" style={{ numberOfLines: 1 }}>
            {s().command?.replace(/\s+/g, " ").slice(0, 84)}
          </Text>
        </If>
      </If>
      <If when={Boolean(longStepDuration(s(), traceLocale()))}>
        <Text testID="work-tool-duration" class="font-mono text-[12px] text-muted-foreground/70 shrink-0" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>
          {longStepDuration(s(), traceLocale())}
        </Text>
      </If>
      <If when={s().status === "failed"}>
        <StepFailure />
      </If>
    </TraceDisclosure>
  );
}

function StepRow(props: { step: WorkStep; active: boolean; isRowOpen?: (rowKey: string) => boolean; onToggle?: (rowKey: string, open: boolean) => void }) {
  return (
    <View class="w-full">
      <If when={props.step.kind === "thinking"}>
        <ThoughtRow step={props.step} initialOpen={props.isRowOpen?.(props.step.key)} onToggle={props.onToggle} />
      </If>
      <If when={props.step.kind !== "thinking" && isRememberedStep(props.step)}>
        <RememberedStepRow step={props.step} active={props.active} />
      </If>
      <If when={props.step.kind !== "thinking" && !isRememberedStep(props.step)}>
        <ToolStepRow step={props.step} active={props.active} initialOpen={props.isRowOpen?.(props.step.key)} onToggle={props.onToggle} />
      </If>
    </View>
  );
}

function ImageStepGrid(props: { paths: string[] }) {
  const attachments = () => props.paths.map((path) => localImage(path, `trace:${path}`));
  return (
    <View testID="trace-image-grid" class="flex-row flex-wrap gap-2 pl-6 pt-0.5">
      <Each of={props.paths} key={(p) => p}>
        {(rawPath) => {
          const name = () => imageFileNameOf(rawPath());
          const item = () => localImage(rawPath(), `trace:${rawPath()}`);
          return (
            <Button
              testID={`trace-image-tile-${name()}`}
              accessibilityLabel={traceText().viewImage(name())}
              onPress={() => void openAttachment(item(), attachments())}
              onContextMenu={(e) => openImageContextMenu(item(), e)}
              style={{ borderCurve: "continuous", width: 120, cursor: INTERACTION_CURSOR.media }}
              class="overflow-hidden rounded-[12px] border-[0.5px] border-hairline bg-foreground/[0.03] hover:bg-foreground/[0.055] hover:opacity-90 active:opacity-85 transition-opacity duration-150"
            >
              <LoadedImage image={item()} radius={0} cursor={INTERACTION_CURSOR.media} box={() => ({ width: 120, height: 72 })} />
              <Text class="px-2 py-1 text-[11px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                {name()}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function StepRows(props: { steps: WorkStep[]; active: boolean; live?: () => boolean; isRowOpen?: (rowKey: string) => boolean; onToggle?: (rowKey: string, open: boolean) => void }) {
  return (
    <View>
      <Each of={props.steps} key={(s) => s.key}>
        {(s) => (
          <Appear fresh={props.live?.() ?? false}>
            <StepRow step={s()} active={props.active} isRowOpen={props.isRowOpen} onToggle={props.onToggle} />
          </Appear>
        )}
      </Each>
    </View>
  );
}

interface GroupLook {
  active: boolean;
  current: boolean;
  stopped: boolean;
  live: () => boolean;
  isRowOpen: (rowKey: string) => boolean;
  onToggle: (rowKey: string, open: boolean) => void;
}

function TraceGroup(props: GroupLook & { steps: WorkStep[] }) {
  const groupKey = () => `group:${props.steps[0]?.key ?? ""}`;
  const inner = signal(props.isRowOpen(groupKey()));
  return (
    <TraceDisclosure
      testID="trace-group"
      level="row"
      open={inner()}
      toggle={() => {
        inner.update((v) => !v);
        props.onToggle(groupKey(), inner());
      }}
      content={<StepRows steps={props.steps} active={props.active} live={props.live} isRowOpen={props.isRowOpen} onToggle={props.onToggle} />}
    >
      <If when={props.current}>
        <ShimmerText testID="trace-current-step" class={`shrink ${TYPE.trace} text-muted-foreground`} style={{ numberOfLines: 1 }}>
          {stepLine(props.steps.at(-1)!, traceLocale())}
        </ShimmerText>
      </If>
      <If when={!props.current}>
        <Text class={`shrink ${ROW_LABEL}`} style={{ numberOfLines: 1 }}>
          {props.stopped ? traceText().attempted : groupTitle(props.steps, props.active, traceLocale())}
        </Text>
      </If>
    </TraceDisclosure>
  );
}

function StepList(props: GroupLook & { steps: WorkStep[]; flat: boolean; nestedGroups?: boolean }) {
  return (
    <If when={props.flat} else={<TraceGroup {...props} />}>
      <If
        when={props.nestedGroups !== false}
        else={<StepRows steps={props.steps} active={props.active} live={props.live} isRowOpen={props.isRowOpen} onToggle={props.onToggle} />}
      >
        <View class="gap-0.5">
          <Each
            of={partitionSettledSteps(
              props.steps,
              (step) => Boolean(stepMark(step)) || step.title === WORKSPACE_CHECKOUT_STEP_TITLE,
            )}
            key={(entry) => entry.key}
          >
            {(entry) => (
              <>
                <If when={entry().kind === "single"}>
                  <StepRow
                    step={(entry() as { kind: "single"; step: WorkStep }).step}
                    active={props.active}
                    isRowOpen={props.isRowOpen}
                    onToggle={props.onToggle}
                  />
                </If>
                <If when={entry().kind === "group"}>
                  <TraceGroup
                    {...props}
                    steps={(entry() as { kind: "group"; steps: WorkStep[] }).steps}
                  />
                </If>
              </>
            )}
          </Each>
        </View>
      </If>
    </If>
  );
}

function TraceGroupWithImages(
  props: GroupLook & { steps: WorkStep[]; flat: boolean; nestedGroups?: boolean; dedupImageNames?: ReadonlySet<string> },
) {
  const ranHere = () => selfMachineId() !== null && currentTodo()?.execution?.machineId === selfMachineId();
  const allImgs = () => (ranHere() ? props.steps.map(stepImagePath).filter((x): x is string => x?.startsWith("/") === true) : []);
  const shownImgs = () => {
    const dedup = props.dedupImageNames;
    return dedup && dedup.size > 0 ? allImgs().filter((p) => !dedup.has(imageFileNameOf(p).toLowerCase())) : allImgs();
  };
  const deduped = () => allImgs().length - shownImgs().length;
  const remembered = () => props.steps.filter(isRememberedStep);
  const otherSteps = () => props.steps.filter((t) => !isRememberedStep(t));
  const nonImgs = () => otherSteps().filter((t) => stepImagePath(t) === null);
  return (
    <View class="gap-2">
      <If when={allImgs().length >= 2}>
        <View class="gap-1.5">
          <View class="flex-row items-center py-2">
            <Text class={`${TYPE.trace} text-muted-foreground`}>
              {deduped() > 0
                ? traceText().viewedImagesDeduped(allImgs().length, shownImgs().length)
                : traceText().viewedImages(allImgs().length)}
            </Text>
          </View>
          <If when={shownImgs().length > 0}>
            <ImageStepGrid paths={shownImgs()} />
          </If>
        </View>
      </If>
      <If when={allImgs().length >= 2 && nonImgs().length > 0}>
        <StepList {...props} steps={nonImgs()} />
      </If>
      <If when={allImgs().length < 2 && otherSteps().length > 0}>
        <StepList {...props} steps={otherSteps()} />
      </If>
      <If when={remembered().length > 0}>
        <View>
          <Each of={remembered()} key={(s) => s.key}>
            {(s) => <RememberedStepRow step={s()} active={props.active} />}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function WorkTraceDisclosure(props: {
  traceKey?: string;
  steps: WorkStep[];
  durationMs?: number;
  dedupImageNames?: ReadonlySet<string>;
  testID?: string;
  triggerTestID?: string;
  label?: string;
  header?: JSX.Element;
  renderCard?: (messageId: string) => JSX.Element | null;
  state?: TraceItem["state"];
}) {
  const saved = readWorkTraceSessionState(props.traceKey);
  const active = () => props.state === "active";
  const isStopped = () => props.state === "stopped";
  const initiallyActive = untracked(active);
  let shown = false;
  let wasActive = initiallyActive || Boolean(saved?.wasActive);
  let everActive = initiallyActive || Boolean(saved?.everActive);
  const uiState = signal(saved ? (!initiallyActive && saved.wasActive ? settleWorkTrace(saved.ui) : saved.ui) : INITIAL_WORK_TRACE_UI_STATE);
  const persist = (nextUi = untracked(uiState)) => writeWorkTraceSessionState(props.traceKey, { ui: nextUi, everActive, wasActive });
  const foldSettle = () => { holdTraceScroll(); animateLayout("fold"); };
  const showing = setTimeout(() => {
    shown = true;
  });
  cleanup(() => clearTimeout(showing));
  const live = () => shown && untracked(active);
  const settled = () => !active() && !isStopped();
  const didWork = () => props.steps.some((s) => s.kind !== "thinking");
  const remembered = () => (settled() ? props.steps.filter(isRememberedStep) : []);
  const hidden = (step: WorkStep) =>
    (settled() && didWork() && isRememberedStep(step)) ||
    (didWork() && step.kind === "thinking" && !step.underway && step.detail.trim() === "");
  const sections = computed(() => {
    const blocks: { key: string; note?: string; cardMessageId?: string; steps: WorkStep[] }[] = [];
    for (const step of props.steps) {
      if (step.kind === "note") {
        const trimmed = step.detail.trim();
        if (trimmed) blocks.push({ key: step.key, note: trimmed, steps: [] });
      } else if (step.kind === "card" && step.cardMessageId) {
        blocks.push({ key: step.key, cardMessageId: step.cardMessageId, steps: [] });
      } else {
        if (!blocks.length || blocks[blocks.length - 1]!.cardMessageId) {
          blocks.push({ key: step.key, steps: [] });
        }
        if (!hidden(step)) blocks[blocks.length - 1]!.steps.push(step);
      }
    }
    return blocks.filter((block) => block.note || block.cardMessageId || block.steps.length > 0);
  });
  const cardSteps = computed(() =>
    props.steps.filter((s) => s.kind === "card" && Boolean(s.cardMessageId)),
  );
  const hasCard = () => cardSteps().length > 0;
  const singleQuietStep = () =>
    !hasCard() &&
    isSingleQuietStep({
      settled: settled(),
      hasHeader: Boolean(props.header),
      hasLabel: Boolean(props.label),
      sectionCount: sections().length,
      firstSectionHasNote: Boolean(sections()[0]?.note),
      firstSectionSteps: sections()[0]?.steps ?? [],
      isRemembered: isRememberedStep,
      hasMark: (step) => Boolean(stepMark(step)),
    });
  const inputs = () => ({ state: props.state, hasHeader: Boolean(props.header), hasLabel: Boolean(props.label), stepCount: props.steps.length, didWork: didWork(), singleQuietStep: singleQuietStep(), everActive });
  const remountSettling = Boolean(saved?.wasActive && !initiallyActive && !reduceMotion() && shouldAnimateWorkTraceSettle(untracked(inputs), untracked(uiState)));
  const settlingCollapse = signal(remountSettling);
  if (remountSettling) {
    wasActive = false;
    persist();
    const timer = setTimeout(() => { foldSettle(); settlingCollapse.set(false); }, 0);
    cleanup(() => clearTimeout(timer));
  }
  const disclosure = computed(() => {
    if (active()) everActive = true;
    return deriveWorkTraceDisclosure(inputs(), uiState());
  });
  effect(() => {
    if (active()) {
      wasActive = true;
      everActive = true;
      const current = untracked(uiState);
      persist(current);
      if (!current.userExpanded && (current.flat || current.userToggled)) {
        queueMicrotask(() => {
          if (untracked(active)) { const next = reactivateWorkTrace(untracked(uiState)); uiState.set(next); persist(next); }
        });
      }
      return;
    }
    if (wasActive) {
      wasActive = false;
      const current = untracked(uiState);
      const settledUi = settleWorkTrace(current);
      if (settledUi !== current) uiState.set(settledUi);
      if (shouldAnimateWorkTraceSettle(untracked(inputs), settledUi)) foldSettle();
      persist(settledUi);
    }
  });
  const isRowOpen = (rowKey: string) => isWorkTraceRowOpen(untracked(uiState), rowKey);
  const onToggleRow = (rowKey: string, open: boolean) => { const next = setWorkTraceRowOpen(untracked(uiState), rowKey, open); uiState.set(next); persist(next); };
  const title = () =>
    props.label ?? turnTitle(props.state === "failed", props.durationMs, traceLocale(), isStopped());
  return (
    <If when={active() || props.steps.length > 0 || Boolean(props.header)}>
      <View testID={props.testID ?? "oar-work-group"} class={`w-full ${MEASURE.workTrace}`}>
        <TraceDisclosure
          testID={props.triggerTestID ?? "trace-turn"}
          level="turn"
          open={disclosure().open || settlingCollapse()}
          hideTrigger={disclosure().hideTrigger}
          reveal={disclosure().reveal}
          fadeTrigger={disclosure().fadeTrigger}
          fixed={sections().length === 0 && !props.header}
          toggle={() => {
            settlingCollapse.set(false);
            const next = toggleWorkTraceTurn(untracked(() => disclosure().open));
            uiState.set(next);
            persist(next);
          }}
          content={
            <View class={props.header ? "gap-2" : "gap-3"}>
              <If when={props.header}>{props.header}</If>
              <Each of={sections()} key={(x) => x.key}>
                {(section, idx) => (
                  <Appear fresh={live() && idx() > 0}>
                  <View class="gap-3">
                    <If when={Boolean(section().note)}>
                      <FindableText
                        findKey={`note:${section().key}`}
                        markdown={withoutMarks(section().note!)}
                        options={REPLY_MARKDOWN}
                        links="open"
                        selectable
                        class={`${READING} text-foreground/85`}
                      />
                    </If>
                    <If when={section().cardMessageId && props.renderCard ? section().cardMessageId : null}>
                      {(id) => props.renderCard!(id())}
                    </If>
                    <If when={section().steps.length === 1 ? section().steps[0] : null}>
                      {(only) => (
                        <StepRow
                          step={only()}
                          active={active()}
                          isRowOpen={isRowOpen}
                          onToggle={onToggleRow}
                        />
                      )}
                    </If>
                    <If when={section().steps.length > 1}>
                      <TraceGroupWithImages
                        steps={section().steps}
                        flat={disclosure().flat}
                        nestedGroups={!props.label && !props.header}
                        active={active()}
                        current={active() && section().key === sections().at(-1)?.key}
                        isRowOpen={isRowOpen}
                        onToggle={onToggleRow}
                        live={live}
                        dedupImageNames={props.dedupImageNames}
                        stopped={
                          isStopped() &&
                          section().steps.some((t) => t.status === "stopped")
                        }
                      />
                    </If>
                  </View>
                  </Appear>
                )}
              </Each>
              <If when={active() && props.steps.length === 0}>
                <View class="py-2">
                  <ShimmerText testID="work-thinking" class={`${TYPE.trace} text-muted-foreground`}>
                    {traceText().thinking}
                  </ShimmerText>
                </View>
              </If>
            </View>
          }
        >
          <Text class={`${ROW_LABEL} ${isStopped() ? "opacity-60 group-hover:opacity-100" : ""}`}>{title()}</Text>
        </TraceDisclosure>
        <If when={!disclosure().open && cardSteps().length > 0 && Boolean(props.renderCard)}>
          <View testID="work-trace-pinned-cards" class="gap-3 pt-3">
            <Each of={cardSteps()} key={(s) => s.key}>
              {(s) => props.renderCard!(s().cardMessageId!)}
            </Each>
          </View>
        </If>
        <If when={remembered().length > 0}>
          <View class="pt-2">
            <Each of={remembered()} key={(s) => s.key}>
              {(s) => <RememberedStepRow step={s()} active={false} />}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

export function CheckoutBranchRow(props: { branch: string }) {
  return (
    <View testID="task-checkout-branch" class="flex-row items-center gap-2 py-2">
      <Text class={`${TYPE.trace} text-muted-foreground shrink-0`}>{traceText().workingDirCreated}</Text>
      <Text class={`${TYPE.trace} font-mono text-muted-foreground/75 shrink`} style={{ numberOfLines: 1 }}>
        {props.branch}
      </Text>
    </View>
  );
}
