import { Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { Icon } from "./icons";
import { SURFACE_PRESETS, surfaceShellClass } from "./surface-tokens";

export function SearchField(props: {
  testID?: string;
  value: string;
  placeholder: string;
  autoFocus?: boolean;
  compact?: boolean;
  class?: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  submitBehavior?: "submit" | "blurAndSubmit" | "newline";
}) {
  return (
    <View
      role="search"
      style={SURFACE_PRESETS.capsule}
      class={`${props.compact ? "h-7 gap-1.5 px-2" : "h-8 gap-2 px-2.5"} flex-row items-center ${surfaceShellClass("capsule")} ${props.class ?? ""}`}
    >
      <Icon name="search" size={14} tone="muted" />
      <Input
        testID={props.testID}
        value={props.value}
        autoFocus={props.autoFocus}
        placeholder={props.placeholder}
        onChange={(e) => props.onChange(e.value)}
        onSubmit={props.onSubmit}
        submitBehavior={props.submitBehavior}
        class="flex-1 h-6 text-[13px] text-foreground"
      />
      <If when={props.value.length > 0}>
        <Button
          testID={props.testID ? `${props.testID}-clear` : undefined}
          accessibilityLabel="清除搜索"
          onPress={() => props.onChange("")}
          class="h-3.5 w-3.5 items-center justify-center rounded-full bg-muted-foreground hover:bg-foreground/80"
        >
          <Icon name="close" size={8} tone="field" strokeWidth={3.2} />
        </Button>
      </If>
    </View>
  );
}

export function EmptyState(props: { title: string; detail?: string; action?: { label: string; onPress: () => void } }) {
  return (
    <View class="flex-1 items-center justify-center gap-1 px-6 py-12">
      <Text class="text-center text-[13px] text-foreground">{props.title}</Text>
      <If when={props.detail}>
        <Text class="text-center text-[12px] text-muted-foreground">{props.detail}</Text>
      </If>
      <If when={props.action}>
        {(action) => (
          <Button
            onPress={() => action().onPress()}
            class="mt-2 h-7 items-center justify-center rounded-full bg-foreground/[0.07] px-3 hover:bg-foreground/[0.12] active:bg-foreground/[0.16]"
          >
            <Text class="text-[12px] font-medium text-foreground">{action().label}</Text>
          </Button>
        )}
      </If>
    </View>
  );
}
