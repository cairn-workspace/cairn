import { cleanup, createAnimatedValue, Easing, effect, reduceMotion, signal, Text, untracked, View, type JSX } from "nsh";
import { animateLayout } from "../lib/animate-layout";
import { Button, Collapsible } from "nsh/base";
import { type ShellToken, shellTokens } from "../lib/shell-tokens";
import { groupTitle, TRACE_TEXT, toolTitle, turnTitle } from "../lib/trace-text";
import type { TraceItem, WorkStep } from "../lib/work-trace";
import { traceLocale } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { Appear } from "../ui/appear";
import { FoldChevron } from "../ui/fold-chevron";
import { Icon } from "../ui/icons";

export const traceText = () => TRACE_TEXT[traceLocale()];

function TraceDisclosure(props: {
  testID: string;
  open: boolean;
  toggle: () => void;
  hideTrigger?: boolean;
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
        <View style={{ opacity }} class={props.hideTrigger ? "" : "pt-2"}>
          {props.content}
        </View>
      }
    >
      <If when={!props.hideTrigger}>
        <Button
          testID={props.testID}
          accessibilityState={{ expanded: props.open }}
          onPress={props.toggle}
          class="self-start max-w-full flex-row items-center gap-1.5 py-0.5 hover:opacity-80 active:opacity-60"
        >
          {props.children}
          <FoldChevron open={props.open} ms={150} />
        </Button>
      </If>
    </Collapsible>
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
  const s = () => props.step;
  const shell = () => s().title === "Run Command";
  const input = () => (shell() ? s().command : s().input || s().command) ?? "";
  const output = () => s().detail || (props.running ? traceText().waitingOutput : "");
  const long = () => [output(), input()].some((text) => preview(text) !== text);
  const shown = (text: string) => (expanded() ? text : preview(text));
  const failed = () => s().status === "failed";
  return (
    <View testID="work-tool-card" class="ml-6 rounded-[10px] bg-foreground/[0.055] p-1.5 gap-1.5">
      <If when={Boolean(input())}>
        <View class="group flex-row items-start gap-2 rounded-md bg-background/55 pl-3 pr-1.5 py-1.5">
          <View class="flex-1 min-w-0 py-0.5">
            <If when={shell()}>
              <ShellCommand command={shown(input())} cwd={s().cwd} />
            </If>
            <If when={!shell()}>
              <Text class={`text-foreground leading-[20px] ${s().icon === "message" ? "text-[13.5px]" : "text-[13px] font-mono"}`}>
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
        <Text class="px-2 py-1 text-[13px] font-mono text-muted-foreground leading-[20px]">
          {shown(output()) || traceText().noOutput}
        </Text>
      </If>
      <If when={long()}>
        <Button
          onPress={() => {
            animateLayout("ease");
            expanded.update((v) => !v);
          }}
          class="items-center py-1 rounded-md hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
        >
          <Text class="text-[12px] text-muted-foreground">{expanded() ? traceText().collapse : traceText().expand}</Text>
        </Button>
      </If>
    </View>
  );
}

function ToolStepRow(props: { step: WorkStep; active: boolean; initial?: boolean }) {
  const open = signal(Boolean(props.initial));
  const s = () => props.step;
  const running = () => props.active && s().status === "running";
  return (
    <TraceDisclosure
      testID="work-tool-row"
      open={open()}
      toggle={() => open.update((v) => !v)}
      content={<StepCard step={s()} running={running()} />}
    >
      <Icon name={s().icon} size={16} tone="muted" />
      <Text class="shrink-0 text-[14px] text-muted-foreground">
        {running() && s().title === "Run Command"
          ? traceText().runningOne
          : s().status === "stopped"
            ? traceText().stopped
            : toolTitle(s().title, traceLocale())}
      </Text>
      <If when={Boolean(s().command)}>
        <Text class="text-[14px] text-muted-foreground/70 shrink" style={{ numberOfLines: 1 }}>
          {s().command?.replace(/\s+/g, " ").slice(0, 84)}
        </Text>
      </If>
      <If when={s().status === "failed"}>
        <StepFailure />
      </If>
    </TraceDisclosure>
  );
}

function TraceGroup(props: { tools: WorkStep[]; active: boolean; stopped: boolean; live: () => boolean }) {
  const inner = signal(false);
  return (
    <TraceDisclosure
      testID="trace-group"
      open={inner()}
      toggle={() => inner.update((v) => !v)}
      content={
        <View class="gap-2">
          <Each of={props.tools} key={(s) => s.key}>
            {(s) => (
              <Appear fresh={props.live()}>
                <ToolStepRow
                  step={s()}
                  active={props.active}
                  initial={props.active && props.tools.length === 1}
                />
              </Appear>
            )}
          </Each>
        </View>
      }
    >
      <Text class="text-[14px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.stopped ? traceText().attempted : groupTitle(props.tools, props.active, traceLocale())}
      </Text>
    </TraceDisclosure>
  );
}

export function WorkTraceDisclosure(props: {
  steps: WorkStep[];
  durationMs?: number;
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
  const tools = () => props.steps.filter((s) => s.kind === "tool");
  const sections = () => {
    const blocks: { key: string; note?: string; tools: WorkStep[] }[] = [];
    for (const step of props.steps) {
      if (step.kind === "thinking") continue;
      if (step.kind === "note") blocks.push({ key: step.key, note: step.detail, tools: [] });
      else {
        if (!blocks.length) blocks.push({ key: step.key, tools: [] });
        blocks[blocks.length - 1].tools.push(step);
      }
    }
    return blocks;
  };
  const title = () => turnTitle(props.state === "failed", props.durationMs, traceLocale());

  const pinned = () => active() || props.state === "stopped";
  return (
    <If when={active() || sections().length > 0}>
      <View testID={props.testID ?? "oar-work-group"} class="w-full max-w-[740px]">
        <TraceDisclosure
          testID="trace-turn"
          open={pinned() || outer()}
          hideTrigger={pinned()}
          toggle={() => outer.update((v) => !v)}
          content={
            <View class="gap-2.5">
              <Each of={sections()} key={(x) => x.key}>
                {(section) => (
                  <Appear fresh={live()}>
                  <View class="gap-2.5">
                    <If when={Boolean(section().note)}>
                      <Text class="text-[15px] text-foreground leading-[23px]">{section().note}</Text>
                    </If>
                    <If when={section().tools.length > 0}>
                      <TraceGroup
                        tools={section().tools}
                        active={active()}
                        live={live}
                        stopped={
                          props.state === "stopped" &&
                          section().tools.some((t) => t.status === "stopped")
                        }
                      />
                    </If>
                  </View>
                  </Appear>
                )}
              </Each>
              <If when={active() && tools().length === 0}>
                <Text class="text-[14px] text-muted-foreground">{traceText().thinking}</Text>
              </If>
            </View>
          }
        >
          <Text class="text-[14px] text-muted-foreground">{title()}</Text>
        </TraceDisclosure>
      </View>
    </If>
  );
}

export function TraceReconnecting() {
  return (
    <Text testID="trace-reconnecting" class="text-[13px] text-muted-foreground">
      {traceText().reconnecting}
    </Text>
  );
}
