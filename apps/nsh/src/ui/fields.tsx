import { type JSX, keymap, cleanup, signal, Text, View } from "nsh";
import { t } from "../i18n";
import { Button, Input } from "nsh/base";
import { Icon } from "./icons";
import { FILL, TEXT_SELECTION_CLASS } from "./surface-tokens";

export const FIELD_SHELL = "h-[34px] rounded-[13px] border border-foreground/20 bg-field";
export const FIELD_FOCUS = "focus:border-foreground/40 focus:ring-1 focus:ring-foreground/40";
const FIELD_FOCUS_WITHIN = "focus-within:border-foreground/40 focus-within:ring-1 focus-within:ring-foreground/40";
const FIELD_WRONG = "border-status-error ring-1 ring-status-error";
export const SHEET_INPUT = `${FIELD_SHELL} ${FIELD_FOCUS} ${TEXT_SELECTION_CLASS} px-3 text-[13px] text-foreground`;
export const SHEET_TEXTAREA = `rounded-[13px] border border-foreground/20 bg-field ${FIELD_FOCUS} ${TEXT_SELECTION_CLASS} px-3 py-2.5 text-[13px] leading-[19px] text-foreground`;

export function FieldFrame(props: { icon?: string; width?: number; wrong?: boolean; class?: string; children?: JSX.Element }) {
  return (
    <View
      style={{ borderCurve: "continuous", ...(props.width ? { width: props.width } : {}) }}
      class={`shrink-0 flex-row items-center gap-2 pl-3 ${FIELD_SHELL} ${props.wrong ? FIELD_WRONG : FIELD_FOCUS_WITHIN} ${props.class ?? "pr-2"}`}
    >
      <If when={props.icon}>{(name) => <Icon name={name()} tone="fg" />}</If>
      {props.children}
    </View>
  );
}

function StepKeys(props: { onStep: (by: number) => void }) {
  cleanup(keymap.bind({ up: () => props.onStep(1), down: () => props.onStep(-1) }, { when: "always" }));
  return null;
}

export function NumberField(props: {
  testID: string;
  accessibilityLabel: string;
  icon?: string;
  value: number;
  steps: readonly number[];
  onChange: (value: number) => void;
}) {
  const typed = signal<string | null>(null);
  const at = () => props.steps.indexOf(props.value);
  const step = (by: number) => {
    typed.set(null);
    const next = props.steps[at() + by];
    if (next !== undefined) props.onChange(next);
  };
  const commit = () => {
    const wanted = Number(typed());
    if (typed() && Number.isFinite(wanted)) {
      props.onChange(props.steps.reduce((best, s) => (Math.abs(s - wanted) < Math.abs(best - wanted) ? s : best)));
    }
    typed.set(null);
  };
  const focused = signal(false);
  return (
    <FieldFrame icon={props.icon} width={96} class="pr-1.5">
      <If when={focused()}>
        <StepKeys onStep={step} />
      </If>
      <Input
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        value={typed() ?? String(props.value)}
        onChange={(e) => typed.set(e.value.replace(/\D/g, ""))}
        onFocus={() => focused.set(true)}
        onBlur={() => {
          focused.set(false);
          commit();
        }}
        onSubmit={commit}
        style={{ fontVariant: ["tabular-nums"] }}
        class={`h-6 min-w-0 flex-1 text-[13px] text-foreground ${TEXT_SELECTION_CLASS}`}
      />
      <View class="h-6 w-4">
        <StepButton testID={`${props.testID}-up`} label={t("ui.fields.increase")} icon="chevron-up" disabled={at() === props.steps.length - 1} onPress={() => step(1)} />
        <StepButton testID={`${props.testID}-down`} label={t("ui.fields.decrease")} icon="chevron-down" disabled={at() === 0} onPress={() => step(-1)} />
      </View>
    </FieldFrame>
  );
}

function StepButton(props: { testID: string; label: string; icon: string; disabled: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-3 w-4 items-center justify-center overflow-hidden rounded-[4px] ${props.disabled ? "opacity-30" : FILL.idle}`}
    >
      <Icon name={props.icon} tone="fg" />
    </Button>
  );
}

export function FieldNote(props: { text: string }) {
  return <Text class="text-[12px] text-muted-foreground">{props.text}</Text>;
}

export function ToggleChip(props: { testID?: string; accessibilityLabel: string; label: string; selected: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      selected={props.selected}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-8 w-8 items-center justify-center rounded-[9px] border ${
        props.selected ? `border-transparent ${FILL.selected}` : `border-foreground/10 ${FILL.idle}`
      }`}
    >
      <Text class={`text-[12px] font-medium ${props.selected ? "text-foreground" : "text-muted-foreground"}`}>{props.label}</Text>
    </Button>
  );
}

export function FooterFact(props: { testID: string; icon: string; label: string; value: string }) {
  return (
    <View class="flex-row items-center gap-1.5">
      <Icon name={props.icon} />
      <Text class="text-[12px] text-muted-foreground">{props.label}</Text>
      <Text testID={props.testID} class="text-[13px] font-medium text-foreground">
        {props.value}
      </Text>
    </View>
  );
}
