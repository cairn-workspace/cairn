import { type JSX, Text, View } from "nsh";
import { Icon } from "./icons";
import { MacButton } from "./primitives";

export const CARD_ROW = {
  shape: { borderRadius: 13, borderCurve: "continuous" },
  fill: "bg-foreground/[0.055]",
  rim: "border-[0.5px] border-foreground/[0.06]",
  title: "text-[13px] font-medium leading-[19px] text-foreground",
  detail: "text-[13px] leading-[19px] text-muted-foreground",
} as const;

export function NoticeCard(props: {
  testID?: string;
  titleTestID?: string;
  tone: "waiting" | "error";
  title: string;
  detail?: string;
  action?: { testID?: string; label: string; busy?: boolean; onPress: () => void };
  children?: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      style={CARD_ROW.shape}
      class={`w-full max-w-[680px] ${props.children ? "gap-2.5 px-3 py-2.5" : "flex-row items-center gap-2.5 px-3 py-2"} ${CARD_ROW.fill} ${CARD_ROW.rim}`}
    >
      <View class={props.children ? "flex-row items-center gap-2.5" : "min-w-0 flex-1 flex-row items-center gap-2.5"}>
        <View class="h-[19px] shrink-0 justify-center self-start">
          <Icon name={props.tone === "error" ? "x-circle" : "info"} size={16} tone={props.tone} />
        </View>
        <View class="min-w-0 flex-1">
          <Text testID={props.titleTestID} class={CARD_ROW.title}>{props.title}</Text>
          <If when={props.detail}>
            <Text class={CARD_ROW.detail}>{props.detail}</Text>
          </If>
        </View>
        <If when={props.action}>
          {(action) => <MacButton testID={action().testID} label={action().label} busy={action().busy} onPress={action().onPress} />}
        </If>
      </View>
      <If when={props.children}>
        <View class="flex-row flex-wrap items-center gap-2 pl-[26px]">{props.children}</View>
      </If>
    </View>
  );
}
