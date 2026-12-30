import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { UiView } from "../../lib/reply-ui/element";
import type { Scope } from "../../lib/reply-ui/evaluate";
import type { UiElement } from "../../lib/reply-ui/parse";
import { GLYPHS } from "../../ui/glyph-registry";
import { Icon } from "../../ui/icons";
import {
  REPLY_UI_TONE_FILLS,
  REPLY_UI_TONES,
  replyUiToneOf as resolveReplyUiTone,
} from "../../ui/reply-ui-tones";
import { FILL, HOVER_FADE } from "../../ui/surface-tokens";

export { REPLY_UI_TONE_FILLS, REPLY_UI_TONES };

export const replyUiToneOf = (view: UiView) => resolveReplyUiTone(view.words("tone"));

const INLINE_BORDER = "border-foreground/[0.12]";
const INLINE_PILL_IDLE = `border ${INLINE_BORDER} ${FILL.idle} active:bg-foreground/[0.14]`;
const INLINE_PILL_GHOST = `${FILL.idle} active:bg-foreground/[0.12]`;
const INLINE_PILL_FULL = `${HOVER_FADE} bg-primary hover:bg-primary/90 active:bg-primary/75`;

export function InlineUiPart(props: {
  node: UiElement;
  scope: Scope;
  streaming?: boolean;
  onReach?: () => void;
}) {
  const view = () => new UiView(props.node, props.scope, props.streaming);
  const name = () => view().name;

  return (
    <>
      <If when={name() === "Badge"}>
        <View
          testID="inline-reply-badge"
          class={`h-[20px] flex-row items-center rounded-full px-2 ${REPLY_UI_TONE_FILLS[replyUiToneOf(view())] ?? "bg-foreground/[0.07]"}`}
        >
          <Text class={`text-[12px] leading-[16px] font-medium ${REPLY_UI_TONES[replyUiToneOf(view())] ?? "text-foreground"}`}>
            {view().text() || view().words("label")}
          </Text>
        </View>
      </If>
      <If when={name() === "Button"}>
        {(() => {
          const variant = () => view().words("variant");
          const full = () => variant() === "primary";
          const ghost = () => variant() === "ghost";
          const icon = () => {
            const raw = view().words("icon");
            return raw && Object.hasOwn(GLYPHS, raw) ? raw : "";
          };
          const label = () => view().text() || view().words("label");
          return (
            <Button
              testID={`reply-button-${label()}`}
              accessibilityLabel={label()}
              disabled={view().flag("disabled")}
              onMouseMove={() => props.onReach?.()}
              onPress={() => {
                if (view().has("onClick")) view().call("onClick");
                else if (view().has("onPress")) view().call("onPress");
              }}
              class={`h-[22px] flex-row items-center justify-center gap-1 rounded-full px-2 ${full() ? INLINE_PILL_FULL : ghost() ? INLINE_PILL_GHOST : INLINE_PILL_IDLE} disabled:opacity-40`}
            >
              <If when={icon()}>
                <Icon name={icon()} size={12} tone={full() ? "primary-fg" : ghost() ? "muted" : "fg"} />
              </If>
              <If when={label()}>
                <Text class={`text-[12px] leading-[16px] font-medium ${full() ? "text-primary-foreground" : ghost() ? "text-muted-foreground" : "text-foreground"}`}>
                  {label()}
                </Text>
              </If>
            </Button>
          );
        })()}
      </If>
      <If when={name() !== "Badge" && name() !== "Button"}>
        <Text
          class={`text-[15px] leading-[24px] ${view().flag("muted") ? "text-muted-foreground" : (REPLY_UI_TONES[replyUiToneOf(view())] ?? "text-foreground")} ${view().flag("strong") ? "font-semibold" : ""}`}
        >
          {view().text()}
        </Text>
      </If>
    </>
  );
}
