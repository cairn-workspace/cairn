import { signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import {
  type RememberedMemoryMeta,
  rememberedMetaOf,
  resolveRememberedMemoryId,
} from "../../lib/remembered-memory";
import { TRACE_TEXT, toolTitle } from "../../lib/trace-text";
import { holdTraceScroll } from "../../lib/trace-scroll-hold";
import type { WorkStep } from "../../lib/work-trace";
import { loadMemories, memories, removeMemory, traceLocale } from "../../store/app-store";
import { FoldChevron } from "../../ui/fold-chevron";
import { TYPE } from "../../ui/typography-tokens";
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
  const error = signal<string | null>(null);
  const s = () => props.step;
  const text = () => TRACE_TEXT[traceLocale()];
  const meta = () => rememberedMetaOf(s());
  const preview = () => meta()?.preview || s().command || "";
  const canUndo = () => Boolean(meta()) && !undone();

  const handleUndo = () => {
    const current = meta();
    if (!current || undoing() || undone()) return;
    error.set(null);
    undoing.set(true);
    void undoRememberedMemory(current)
      .then((ok) => {
        if (ok) {
          undone.set(true);
        } else {
          error.set(text().rememberedUndoFailed);
        }
      })
      .catch(() => {
        error.set(text().rememberedUndoFailed);
      })
      .finally(() => {
        undoing.set(false);
      });
  };

  return (
    <View testID="work-remembered-row" class="w-full">
      <View class="self-start max-w-full flex-row items-center gap-2 py-2">
        <Button
          testID="work-remembered-toggle"
          accessibilityState={{ expanded: open() }}
          onPress={() => {
            holdTraceScroll();
            open.update((v) => !v);
          }}
          class="group min-w-0 shrink flex-row items-center gap-2 -ml-2 pl-2"
        >
          <Text
            testID="work-remembered-label"
            class={`${TYPE.trace} shrink-0 ${undone() ? "text-muted-foreground/55 line-through" : "text-muted-foreground group-hover:text-foreground"}`}
            style={{ numberOfLines: 1 }}
          >
            {toolTitle(s(), traceLocale())}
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
            class="shrink-0 py-0.5 active:opacity-70"
          >
            <Text class="text-[12px] text-muted-foreground underline hover:text-foreground">
              {undoing() ? text().rememberedUndoing : text().rememberedUndo}
            </Text>
          </Button>
        </If>
        <If when={undone()}>
          <Text
            testID="work-remembered-undone"
            class="shrink-0 py-0.5 text-[12px] text-muted-foreground/65"
          >
            {text().rememberedUndone}
          </Text>
        </If>
        <If when={error()}>
          {(message) => (
            <View testID="work-remembered-error" role="alert" class="flex-row items-center gap-1.5">
              <Text class="text-[12px] text-status-error">{message()}</Text>
              <Button
                testID="work-remembered-error-dismiss"
                onPress={() => error.set(null)}
                class="px-1 py-0.5"
              >
                <Text class="text-[12px] text-muted-foreground">×</Text>
              </Button>
            </View>
          )}
        </If>
      </View>
      <Collapsible
        class="w-full"
        open={open()}
        reveal
        content={
          <StepExpandCard testID="work-remembered-card" indent={false} class="mb-2">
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
