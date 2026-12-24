import { cleanup, createAnimatedValue, Easing, effect, Image, reduceMotion, signal, Text, untracked, View, type JSX } from "nsh";
import { animateLayout } from "../lib/animate-layout";
import { Button, Collapsible, TextView } from "nsh/base";
import { type ShellToken, shellTokens } from "../lib/shell-tokens";
import { groupTitle, thoughtTitle, TRACE_TEXT, toolTitle, turnTitle } from "../lib/trace-text";
import { type QuestionCard, settledCard } from "../lib/pending-question";
import { stepImagePath, type TraceItem, type WorkStep } from "../lib/work-trace";
import { activeTaskTodo, openAttachment, selfMachineId, settledQuestions, traceLocale } from "../store/app-store";
import { QuestionInConversation } from "./QuestionPanel";
import { CopyButton } from "../ui/copy-button";
import { Appear } from "../ui/appear";
import { FoldChevron } from "../ui/fold-chevron";
import { Icon } from "../ui/icons";
import { ShimmerText } from "../ui/loading";
import { READING } from "../ui/surface-tokens";
import { imageFileNameOf, localImage, localImageSrc } from "../lib/message-attachments";

export const traceText = () => TRACE_TEXT[traceLocale()];
export const helperState = (status = "") => traceText().helperStates[status] ?? status;

function TraceDisclosure(props: {
  testID: string;
  open: boolean;
  toggle: () => void;
  hideTrigger?: boolean;
  level: "turn" | "row";
  fixed?: boolean;
  content: JSX.Element;
  children: JSX.Element;
}) {
  const opacity = createAnimatedValue(props.open ? 1 : 0);
  effect(() => {
    const open = props.open;
    if (reduceMotion() || props.hideTrigger) {
      opacity.set(open ? 1 : 0);
      return;
    }
    void opacity.timing(open ? 1 : 0, {
      duration: open ? 200 : 120,
      delay: open ? 40 : 0,
      easing: Easing.out(Easing.cubic),
    });
  });
  return (
    <Collapsible
      class="w-full"
      open={props.open}
      reveal
      content={
        <View style={{ opacity }} class={props.hideTrigger ? "" : props.level === "turn" ? "pt-4" : "pb-2 pt-2"}>
          {props.content}
        </View>
      }
    >
      <If when={!props.hideTrigger}>
        <Button
          testID={props.testID}
          accessibilityState={{ expanded: props.open }}
          disabled={props.fixed}
          onPress={props.toggle}
          class={`group self-start max-w-full flex-row items-center ${props.level === "turn" ? "gap-1" : "-mx-2 gap-2 px-2 py-2"}`}
        >
          {props.children}
          <If when={!props.fixed}>
            <View
              testID={`${props.testID}-chevron`}
              class={`${props.level === "turn" ? "" : "-ml-1"} transition-opacity duration-150 ${
                props.open ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
              }`}
            >
              <FoldChevron open={props.open} ms={150} />
            </View>
          </If>
        </Button>
      </If>
    </Collapsible>
  );
}

const ROW_LABEL = "text-read text-muted-foreground/75 transition-colors duration-150 group-hover:text-foreground";
const TURN_LABEL = "text-read text-muted-foreground/75 transition-colors duration-150 group-hover:text-foreground";

function ThoughtRow(props: { step: WorkStep }) {
  const open = signal(false);
  const s = () => props.step;
  const words = () => s().detail.trim();
  return (
    <TraceDisclosure
      testID="work-thought-row"
      open={open()}
      level="row"
      fixed={words() === ""}
      toggle={() => open.update((v) => !v)}
      content={
        <View testID="work-thought-text" class="flex-row">
          <View class="w-0.5 shrink-0 rounded-full bg-fill-strong" />
          <TextView
            markdown={words()}
            selectable
            options={{ streaming: s().underway === true }}
            class="ml-3 mr-4 flex-1 text-read text-muted-foreground leading-[23px]"
          />
        </View>
      }
    >
      <If when={s().underway}>
        <ShimmerText testID="work-thinking" class="text-read text-muted-foreground/75" style={{ numberOfLines: 1 }}>
          {thoughtTitle(s(), traceLocale())}
        </ShimmerText>
      </If>
      <If when={!s().underway}>
        <Text class={`shrink ${words() ? ROW_LABEL : "text-read text-muted-foreground/75"}`} style={{ numberOfLines: 1 }}>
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
    <Text class="flex-1 min-w-0 text-body font-mono text-foreground leading-[20px]">
      <Text class="text-muted-foreground">{props.cwd ? `${props.cwd} $ ` : "$ "}</Text>
      <If when={colored()}>
        <Each of={shellTokens(props.command)}>
          {(token) => <Text class={SHELL_TONE[token().kind]}>{token().text}</Text>}
        </Each>
      </If>
      <If when={!colored()}>{props.command}</If>
    </Text>
  );
}

function StepFailure(props: { exitCode?: number }) {
  return (
    <View class="flex-row items-center gap-1.5 shrink-0">
      <Icon name="x-circle" size={15} tone="error" />
      <Text class="text-body text-status-error">
        {props.exitCode === undefined ? traceText().failure : `${traceText().failure} · ${traceText().exitCode(props.exitCode)}`}
      </Text>
    </View>
  );
}

function StepCard(props: { step: WorkStep; running: boolean }) {
  const expanded = signal(false);
  const s = () => props.step;
  const shell = () => s().title === "Run Command";
  const input = () => (shell() ? s().command : s().input || s().command) ?? "";
  const output = () => s().detail || (props.running ? traceText().waitingOutput : "");
  const long = () => [output(), input()].some((text) => preview(text) !== text);
  const shown = (text: string) => (expanded() ? text : preview(text));
  const failed = () => s().status === "failed";
  return (
    <View testID="work-tool-card" class="rounded-row bg-fill p-1.5 gap-1.5">
      <If when={Boolean(input())}>
        <View class="group flex-row items-start gap-2 rounded-md bg-background/55 pl-3 pr-1.5 py-1.5">
          <View class="flex-1 min-w-0 py-0.5">
            <If when={shell()}>
              <ShellCommand command={shown(input())} cwd={s().cwd} />
            </If>
            <If when={!shell()}>
              <Text class={`text-foreground leading-[20px] ${s().icon === "message" ? "text-body" : "text-body font-mono"}`}>
                {shown(input())}
              </Text>
            </If>
          </View>
          <CopyButton
            testID="copy-step-input"
            text={input}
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
        <Text class="px-2 py-1 text-body font-mono text-muted-foreground leading-[20px]">
          {shown(output()) || traceText().noOutput}
        </Text>
      </If>
      <If when={long()}>
        <Button
          onPress={() => {
            animateLayout("ease");
            expanded.update((v) => !v);
          }}
          class="items-center py-1 rounded-md hover:bg-fill active:bg-fill-press"
        >
          <Text class="text-note text-muted-foreground">{expanded() ? traceText().collapse : traceText().expand}</Text>
        </Button>
      </If>
    </View>
  );
}

function ToolStepRow(props: { step: WorkStep; active: boolean; alone?: boolean }) {
  const open = signal(false);
  const s = () => props.step;
  const running = () => props.active && s().status === "running";
  const told = () => !props.alone && Boolean(s().description);
  const title = () => {
    if (told()) return s().description ?? "";
    if (s().title === "Find Tools") return traceText().foundTools(s().count ?? 1);
    if (running() && s().title === "Run Command") return traceText().runningOne;
    return s().status === "stopped" ? traceText().stopped : toolTitle(s().title, traceLocale());
  };
  const aside = () =>
    !told() && s().title === "Run Command" && s().command
      ? [s().command!.replace(/\s+/g, " ").slice(0, 84)]
      : [];
  return (
    <TraceDisclosure
      testID="work-tool-row"
      level="row"
      open={open()}
      toggle={() => open.update((v) => !v)}
      content={<StepCard step={s()} running={running()} />}
    >
      <If when={s().status === "failed"}>
        <View testID="work-step-failure-icon" class="shrink-0">
          <Icon name="x-circle" size={16} tone="error" />
        </View>
      </If>
      <If when={running()}>
        <ShimmerText testID="work-tool-running" class={`${told() ? "shrink" : "shrink-0"} text-read text-muted-foreground/75`} style={{ numberOfLines: 1 }}>
          {title()}
        </ShimmerText>
      </If>
      <If when={!running()}>
        <Text class={`${told() ? "shrink" : "shrink-0"} ${ROW_LABEL}`} style={{ numberOfLines: 1 }}>
          {title()}
        </Text>
      </If>
      <Each of={aside()}>
        {(words) => (
          <Text class="shrink text-read text-muted-foreground/55" style={{ numberOfLines: 1 }}>
            {words()}
          </Text>
        )}
      </Each>
    </TraceDisclosure>
  );
}

function StepRow(props: { step: WorkStep; active: boolean; alone?: boolean }) {
  return (
    <View class="w-full">
      <If when={props.step.kind === "thinking"}>
        <ThoughtRow step={props.step} />
      </If>
      <If when={props.step.kind !== "thinking"}>
        <ToolStepRow step={props.step} active={props.active} alone={props.alone} />
      </If>
    </View>
  );
}

function ImageStepGrid(props: { paths: string[] }) {
  const attachments = () => props.paths.map((path) => localImage(path, `trace:${path}`));
  return (
    <View testID="trace-image-grid" class="flex-row flex-wrap gap-2 pt-0.5">
      <Each of={props.paths} key={(p) => p}>
        {(rawPath) => {
          const name = () => imageFileNameOf(rawPath());
          const uri = () => localImageSrc(rawPath());
          return (
            <Button
              testID={`trace-image-tile-${name()}`}
              accessibilityLabel={`查看 ${name()}`}
              onPress={() => void openAttachment(localImage(rawPath(), `trace:${rawPath()}`), attachments())}
              style={{ borderCurve: "continuous", width: 120 }}
              class="overflow-hidden rounded-row border-[0.5px] border-hairline bg-fill active:opacity-85"
            >
              <Image src={uri()} style={{ width: 120, height: 72, objectFit: "cover" }} />
              <Text class="px-2 py-1 text-mini font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                {name()}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function SectionSteps(props: { steps: WorkStep[]; active: boolean; live: () => boolean; dedupImageNames?: ReadonlySet<string> }) {
  const ranHere = () => selfMachineId() !== null && activeTaskTodo()?.execution?.machineId === selfMachineId();
  const allImgs = () => (ranHere() ? props.steps.map(stepImagePath).filter((x): x is string => x?.startsWith("/") === true) : []);
  const shownImgs = () => {
    const dedup = props.dedupImageNames;
    return dedup && dedup.size > 0 ? allImgs().filter((p) => !dedup.has(imageFileNameOf(p).toLowerCase())) : allImgs();
  };
  const deduped = () => allImgs().length - shownImgs().length;
  const nonImgs = () => (allImgs().length >= 2 ? props.steps.filter((t) => stepImagePath(t) === null) : props.steps);
  const singleTool = () => nonImgs().filter((step) => step.kind === "tool").length === 1;
  return (
    <View class="gap-2">
      <If when={allImgs().length >= 2}>
        <View class="gap-1.5">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-body text-muted-foreground">
              {deduped() > 0 ? `查看了 ${allImgs().length} 张图片（另有 ${shownImgs().length} 张未在正文展示）` : `查看了 ${allImgs().length} 张图片`}
            </Text>
          </View>
          <If when={shownImgs().length > 0}>
            <ImageStepGrid paths={shownImgs()} />
          </If>
        </View>
      </If>
      <If when={nonImgs().length > 0}>
        <View>
          <Each of={nonImgs()} key={(s) => s.key}>
            {(s) => (
              <Appear fresh={props.live()}>
                <StepRow step={s()} active={props.active} alone={singleTool()} />
              </Appear>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function WorkTraceDisclosure(props: {
  steps: WorkStep[];
  durationMs?: number;
  dedupImageNames?: ReadonlySet<string>;
  testID?: string;
  state?: TraceItem["state"];
}) {
  const outer = signal(false);
  const active = () => props.state === "active";
  let shown = false;
  const showing = setTimeout(() => {
    shown = true;
  });
  cleanup(() => clearTimeout(showing));
  const live = () => shown && untracked(active);
  effect(() => {
    if (active()) outer.set(false);
  });
  const sections = () => {
    const blocks: { key: string; note?: string; question?: QuestionCard; steps: WorkStep[] }[] = [];
    for (const step of props.steps) {
      if (step.kind === "note") blocks.push({ key: step.key, note: step.detail, steps: [] });
      else if (step.kind === "question" && step.question) blocks.push({ key: step.key, question: step.question, steps: [] });
      else {
        if (!blocks.length || blocks[blocks.length - 1].question || blocks[blocks.length - 1].note) blocks.push({ key: step.key, steps: [] });
        blocks[blocks.length - 1].steps.push(step);
      }
    }
    return blocks;
  };
  const pinnedQuestions = () =>
    props.steps.flatMap((step) => (step.kind === "question" && step.question ? [{ key: step.key, card: step.question }] : []));
  const singleSection = () =>
    sections().length === 1 && !sections()[0]!.note && !sections()[0]!.question ? sections()[0]!.steps : null;
  const directStep = () => {
    if (active() || props.state === "stopped" || props.state === "failed") return null;
    const only = singleSection();
    if (!only || only.length !== 1) return null;
    const s = only[0]!;
    return s.kind === "thinking" || (s.kind === "tool" && !s.description) ? s : null;
  };
  const title = () => {
    const only = singleSection();
    if (props.state === "stopped" && only && only.length > 0 && only.every((s) => s.kind === "tool" && s.title === "Run Command"))
      return traceText().attempted;
    if (props.state !== "failed" && props.state !== "stopped" && only && only.length > 0 && only.every((s) => s.kind === "tool"))
      return groupTitle(only, false, traceLocale());
    return turnTitle(props.state, props.durationMs, traceLocale());
  };
  const pinned = () => active();
  const expanded = () => pinned() || outer();
  return (
    <If when={active() || sections().length > 0}>
      <If
        when={directStep()}
        else={
          <View testID={props.testID ?? "oar-work-group"} class={`w-full max-w-[740px] ${!expanded() && pinnedQuestions().length > 0 ? "gap-2.5" : ""}`}>
            <TraceDisclosure
              testID="trace-turn"
              level="turn"
              open={expanded()}
              hideTrigger={pinned()}
              toggle={() => outer.update((v) => !v)}
              content={
                <View class="gap-4">
                  <Each of={sections()} key={(x) => x.key}>
                    {(section) => (
                      <Appear fresh={live()}>
                        <View class="gap-4">
                          <If when={Boolean(section().note)}>
                            <Text class={`${READING} text-foreground/85`}>{section().note}</Text>
                          </If>
                          <If when={section().question}>
                            {(card) => <QuestionInConversation card={settledCard(card(), settledQuestions().get(card().requestId))} />}
                          </If>
                          <If when={section().steps.length > 0}>
                            <SectionSteps
                              steps={section().steps}
                              active={active() && (section().key === sections().at(-1)?.key || section().steps.some((s) => s.status === "running"))}
                              live={live}
                              dedupImageNames={props.dedupImageNames}
                            />
                          </If>
                        </View>
                      </Appear>
                    )}
                  </Each>
                  <If when={active() && props.steps.length === 0}>
                    <ShimmerText class="text-read text-muted-foreground/75">{traceText().thinking}</ShimmerText>
                  </If>
                </View>
              }
            >
              <Text class={TURN_LABEL}>{title()}</Text>
            </TraceDisclosure>
            <If when={!expanded() && pinnedQuestions().length > 0}>
              <View class="gap-2">
                <Each of={pinnedQuestions()} key={(item) => item.key}>
                  {(item) => <QuestionInConversation card={settledCard(item().card, settledQuestions().get(item().card.requestId))} />}
                </Each>
              </View>
            </If>
          </View>
        }
      >
        {(only) => (
          <View testID={props.testID ?? "oar-work-group"} class="w-full max-w-[740px]">
            <StepRow step={only()} active={false} alone={only().kind === "tool"} />
          </View>
        )}
      </If>
    </If>
  );
}

export function TraceReconnecting() {
  return (
    <Text testID="trace-reconnecting" class="text-body text-muted-foreground">
      {traceText().reconnecting}
    </Text>
  );
}
