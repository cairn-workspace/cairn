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
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { TRACE_ROW_LABEL, TraceDisclosureTrigger } from "../../ui/trace-disclosure";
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
  const undone = signal(false);
  const action = useFallibleAction({ resetOn: () => `${props.step.kind}:${props.step.command ?? ''}` });
  const s = () => props.step;
  const text = () => TRACE_TEXT[traceLocale()];
  const meta = () => rememberedMetaOf(s());
  const preview = () => meta()?.preview || s().command || "";
  const canUndo = () => Boolean(meta()) && !undone();

  const handleUndo = () => {
    const current = meta();
    if (!current || undone()) return;
    return action.run(
      async () => {
        const ok = await undoRememberedMemory(current);
        if (!ok) return { ok: false, error: text().rememberedUndoFailed };
        undone.set(true);
        return { ok: true };
      },
      { fallbackError: text().rememberedUndoFailed },
    );
  };

  return (
    <View testID="work-remembered-row" class="w-full">
      <View class="self-start max-w-full flex-row items-center gap-2 py-2">
        <TraceDisclosureTrigger
          testID="work-remembered-toggle"
          variant="inline"
          open={open()}
          onPress={() => {
            holdTraceScroll();
            open.update((v) => !v);
          }}
        >
          <Text
            testID="work-remembered-label"
            class={`shrink-0 ${undone() ? `${TYPE.trace} text-muted-foreground/55 line-through` : TRACE_ROW_LABEL}`}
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
        </TraceDisclosureTrigger>
        <If when={canUndo()}>
          <Button
            testID="work-remembered-undo"
            disabled={action.pending()}
            onPress={() => void handleUndo()}
            class="shrink-0 py-0.5 active:opacity-70"
          >
            <Text class="text-[12px] text-muted-foreground underline hover:text-foreground">
              {action.pending() ? text().rememberedUndoing : text().rememberedUndo}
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
      </View>
      <InlineErrorSlot
        slotTestID="work-remembered-error-slot"
        testID="work-remembered-error"
        compact
        message={action.error()}
        onRetry={() => void handleUndo()}
        onDismiss={action.clearError}
      />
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
