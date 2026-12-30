import { type JSX, View } from "nsh";

export function StepExpandCard(props: {
  testID?: string;
  indent?: boolean;
  class?: string;
  children: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      class={`${props.indent === false ? "" : "ml-6 "}rounded-[10px] bg-foreground/[0.055] p-1.5 gap-1.5 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}
