import { signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import {
  type RememberedMemoryMeta,
  rememberedMetaOf,
  resolveRememberedMemoryId,
} from "../lib/remembered-memory";
import { TRACE_TEXT, toolTitle } from "../lib/trace-text";
import { holdTraceScroll } from "../lib/trace-scroll-hold";
import type { WorkStep } from "../lib/work-trace";
import { loadMemories, memories, removeMemory, traceLocale } from "../store/app-store";
import { FoldChevron } from "../ui/fold-chevron";
import { Icon } from "../ui/icons";
import { TYPE } from "../ui/typography-tokens";
import { StepExpandCard } from "./StepExpandCard";

async function undoRememberedMemory(meta: RememberedMemoryMeta): Promise<boolean> {
  let targetId = resolveRememberedMemoryId(meta, memories());
  if (!targetId) {
    await loadMemories();
    targetId = resolveRememberedMemoryId(meta, memories());
  }
  if (!targetId) return false;
  return removeMemory(targetId);
}

export function RememberedStepRow(props: { step: WorkStep; active: boolean }) {
  const open = signal(false);
  const undoing = signal(false);
  const undone = signal(false);
  const s = () => props.step;
  const text = () => TRACE_TEXT[traceLocale()];
  const meta = () => rememberedMetaOf(s());
  const preview = () => meta()?.preview || s().command || "";
  const canUndo = () => Boolean(meta()) && !undone();

  const handleUndo = () => {
    const current = meta();
    if (!current || undoing() || undone()) return;
    undoing.set(true);
    void undoRememberedMemory(current)
      .then((ok) => {
        if (ok) undone.set(true);
      })
      .finally(() => {
        undoing.set(false);
      });
  };

  return (
    <View testID="work-remembered-row" class="w-full">
      <View class="flex-row items-center gap-2 py-2">
        <Button
          testID="work-remembered-toggle"
          accessibilityState={{ expanded: open() }}
          onPress={() => {
            holdTraceScroll();
            open.update((v) => !v);
          }}
          class="group min-w-0 flex-1 flex-row items-center gap-2 -ml-2 pl-2"
        >
          <View class="shrink-0">
            <Icon name="sparkles" size={16} tone="muted" />
          </View>
          <Text
            testID="work-remembered-label"
            class={`${TYPE.trace} shrink-0 ${undone() ? "text-muted-foreground/55 line-through" : "text-muted-foreground group-hover:text-foreground"}`}
            style={{ numberOfLines: 1 }}
          >
            {toolTitle(s().title, traceLocale())}
          </Text>
          <If when={Boolean(preview())}>
            <Text
              testID="work-remembered-preview"
              class={`${TYPE.trace} shrink ${undone() ? "text-muted-foreground/45 line-through" : "text-muted-foreground/75"}`}
              style={{ numberOfLines: 1 }}
            >
              {preview()}
            </Text>
          </If>
          <View
            class={`-ml-1 transition-opacity duration-150 ${open() ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"}`}
          >
            <FoldChevron open={open()} ms={150} />
          </View>
        </Button>
        <If when={canUndo()}>
          <Button
            testID="work-remembered-undo"
            disabled={undoing()}
            onPress={handleUndo}
            style={{ borderCurve: "continuous" }}
            class="shrink-0 rounded-md border-[0.5px] border-hairline bg-foreground/[0.04] px-2.5 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
          >
            <Text class="text-[12px] font-medium text-foreground/80">
              {undoing() ? text().rememberedUndoing : text().rememberedUndo}
            </Text>
          </Button>
        </If>
        <If when={undone()}>
          <Text
            testID="work-remembered-undone"
            class="shrink-0 px-2 py-0.5 text-[12px] text-muted-foreground/65"
          >
            {text().rememberedUndone}
          </Text>
        </If>
      </View>
      <Collapsible
        class="w-full"
        open={open()}
        reveal
        content={
          <StepExpandCard testID="work-remembered-card" class="mb-2">
            <View class="rounded-md bg-background/55 px-3 py-1.5 gap-1">
              <If when={Boolean(meta()?.path)}>
                <Text class="font-mono text-[12px] text-muted-foreground/75" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>
                  {meta()?.path}
                </Text>
              </If>
              <Text class="text-[13px] leading-[20px] text-foreground">
                {meta()?.preview || s().input || s().detail}
              </Text>
            </View>
          </StepExpandCard>
        }
      >
        <View />
      </Collapsible>
    </View>
  );
}
