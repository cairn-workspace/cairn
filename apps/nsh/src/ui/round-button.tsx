import { createMotion, reduceMotion, View } from "nsh";
import { Button } from "nsh/base";
import { ComposerMark } from "./icons";
import { Spinner } from "./loading";
import { NativeTooltip } from "./native-tooltip";
import { FILL } from "./surface-tokens";

export interface RoundAction {
  id: string;
  label: string;
  mark: "send" | "dictate" | "talk" | "stop" | "busy";
  filled?: boolean;
  disabled?: boolean;
  keys?: readonly string[];
  onPress: () => void;
}

function ActionMark(props: { mark: RoundAction["mark"]; filled: boolean; disabled: boolean }) {
  const arrive = createMotion(
    reduceMotion() ? {} : { enter: { keyframes: { opacity: [0, 1], scale: [0.6, 1] }, duration: 180, easing: "easeOut" } },
  );
  const quiet = () => !props.filled || props.disabled;
  const mark = () => (props.mark === "stop" || props.mark === "busy" ? null : props.mark);
  return (
    <View style={{ opacity: arrive.opacity, transform: arrive.transform }} class="h-4 w-4 items-center justify-center">
      <If when={mark()}>{(name) => <ComposerMark name={name()} tone={quiet() ? "muted" : "primary-fg"} />}</If>
      <If when={props.mark === "stop"}>
        <View style={{ width: 12, height: 12, borderRadius: 3 }} class={quiet() ? "bg-foreground" : "bg-primary-foreground"} />
      </If>
      <If when={props.mark === "busy"}>
        <Spinner size={14} />
      </If>
    </View>
  );
}

export function RoundButton(props: {
  action: RoundAction;
  tooltip?: string;
  onPressDown?: () => void;
  onPressUp?: () => void;
  onContextMenu?: () => void;
}) {
  const filled = () => props.action.filled === true;
  const disabled = () => props.action.disabled === true;
  const skin = () => {
    if (!filled()) return `${FILL.idle} active:bg-foreground/[0.14]`;
    return disabled() ? "bg-foreground/[0.11]" : "bg-primary active:bg-primary/75";
  };
  return (
    <NativeTooltip text={props.tooltip ?? props.action.label} keys={props.action.keys}>
      <Button
        testID={props.action.id}
        accessibilityLabel={props.action.label}
        disabled={disabled()}
        onPressDown={props.onPressDown}
        onPressUp={props.onPressUp}
        onContextMenu={props.onContextMenu}
        onPress={() => props.action.onPress()}
        class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${skin()}`}
      >
        <Each of={[props.action.mark]} key={(mark) => mark}>
          {(mark) => <ActionMark mark={mark()} filled={filled()} disabled={disabled()} />}
        </Each>
      </Button>
    </NativeTooltip>
  );
}
