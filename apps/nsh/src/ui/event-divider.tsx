import { createAnimatedValue, Easing, effect, type JSX, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { t } from "../i18n";
import { CopyButton } from "./copy-button";
import { FoldChevron } from "./fold-chevron";
import { FILL, HOVER_FADE } from "./surface-tokens";

const SWITCH_RULE_LEFT = "linear-gradient(to right, transparent, black)";
const SWITCH_RULE_RIGHT = "linear-gradient(to left, transparent, black)";

export function EventDivider(props: { testID: string; children?: JSX.Element }) {
  return (
    <View testID={props.testID} class="w-full flex-row items-center justify-center gap-2.5 py-0.5">
      <View class="h-px min-w-6 max-w-[150px] flex-1 bg-foreground/20" style={{ maskImage: SWITCH_RULE_LEFT }} />
      <View class="shrink flex-row flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5" style={{ userSelect: "none" }}>{props.children}</View>
      <View class="h-px min-w-6 max-w-[150px] flex-1 bg-foreground/20" style={{ maskImage: SWITCH_RULE_RIGHT }} />
    </View>
  );
}

export function DividerAction(props: { testID: string; label: string; disabled?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-6 items-center justify-center rounded-[7px] px-2 ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <Text class={`text-[13px] font-medium ${props.disabled ? "text-muted-foreground" : "text-foreground"}`}>{props.label}</Text>
    </Button>
  );
}

function Reveal(props: { open: boolean; children?: JSX.Element }) {
  const opacity = createAnimatedValue(untracked(() => props.open) ? 1 : 0);
  effect(() => {
    const open = props.open;
    if (reduceMotion()) {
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
    <View style={{ opacity }} class="w-full pt-2.5">
      {props.children}
    </View>
  );
}

/**
 * The one way a conversation tells an event: grey words between two rules, and everything else behind "Details".
 * Times, accounts, providers and actions belong in the detail.
 */
export function QuietLine(props: {
  testID: string;
  label: string;
  labelTestID?: string;
  labelWrap?: (label: JSX.Element) => JSX.Element;
  toggleTestID?: string;
  toggleLabel?: string;
  detail?: () => JSX.Element;
  hasDetail?: boolean;
  defaultOpen?: boolean;
  onOpen?: () => void;
  children?: JSX.Element;
}) {
  const open = signal(Boolean(untracked(() => props.defaultOpen)));
  const expandable = () => props.detail !== undefined && props.hasDetail !== false;
  const label = () => (
    <Text testID={props.labelTestID} class="min-w-0 shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
      {props.label}
    </Text>
  );
  const line = () => (
    <EventDivider testID={props.testID}>
      <View class="min-w-0 max-w-full shrink flex-row items-center gap-x-1.5">
        {props.labelWrap ? props.labelWrap(label()) : label()}
        <If when={expandable()}>
          <Button
            testID={props.toggleTestID ?? `${props.testID}-toggle`}
            accessibilityState={{ expanded: open() }}
            onPress={() => {
              const next = !open();
              open.set(next);
              if (next) props.onOpen?.();
            }}
            style={{ borderCurve: "continuous" }}
            class={`group h-6 shrink-0 flex-row items-center gap-1 rounded-[7px] pl-2 pr-1.5 ${HOVER_FADE} hover:bg-foreground/[0.085] active:bg-foreground/[0.14]`}
          >
            <Text class="text-[13px] text-muted-foreground transition-colors duration-150 group-hover:text-foreground">
              {props.toggleLabel ?? t("convParts.details")}
            </Text>
            <FoldChevron open={open()} ms={150} size={12} />
          </Button>
        </If>
      </View>
      {props.children}
    </EventDivider>
  );
  return (
    <View class="w-full">
      <If when={expandable()} else={line()}>
        <Collapsible class="w-full" open={open()} reveal content={<Reveal open={open()}>{props.detail?.()}</Reveal>}>
          {line()}
        </Collapsible>
      </If>
    </View>
  );
}

export function QuietDetail(props: { testID?: string; children?: JSX.Element }) {
  return (
    <View
      testID={props.testID}
      style={{ borderCurve: "continuous" }}
      class="w-full max-w-[620px] self-center gap-2.5 rounded-[16px] border-[0.5px] border-foreground/[0.08] bg-card px-3.5 py-3"
    >
      {props.children}
    </View>
  );
}

/** Words kept as they arrived, with a way to copy them. */
export function PlainDetail(props: { testID: string; text: string; title?: string; copyText?: string }) {
  return (
    <QuietDetail testID={props.testID}>
      <View class="flex-row items-start justify-between gap-2">
        <View class="min-w-0 flex-1 gap-1">
          <If when={props.title}>
            {(title) => (
              <Text
                testID={`${props.testID}-title`}
                class="text-[12px] text-muted-foreground"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {title()}
              </Text>
            )}
          </If>
          <Text testID={`${props.testID}-text`} class="text-[13px] leading-[20px] text-foreground" style={{ userSelect: "text" }}>
            {props.text}
          </Text>
        </View>
        <CopyButton
          testID={`${props.testID}-copy`}
          text={() => props.copyText ?? props.text}
          label={t("convParts.copy")}
          copiedLabel={t("convParts.copied")}
        />
      </View>
    </QuietDetail>
  );
}
