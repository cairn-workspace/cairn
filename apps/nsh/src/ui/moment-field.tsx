import { Text, View } from "nsh";
import { clockLabel, momentLabel } from "../lib/automation-cadence";
import { Icon } from "./icons";
import { hasNativeControls, NativeDateField } from "./native-controls";
import { PopUpButton } from "./primitives";
import { SHEET_FIELD } from "./settings-parts";

const DAYS_AHEAD = 30;
const MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];

export function nextFullHour(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1).getTime();
}

export function MomentField(props: { testID: string; value: number; withDate?: boolean; onChange: (value: number) => void }) {
  if (hasNativeControls) {
    return (
      <View style={{ borderCurve: "continuous" }} class={`shrink-0 flex-row items-center gap-2 pl-3 pr-2 ${SHEET_FIELD}`}>
        <Icon name="clock" size={14} tone="fg" />
        <NativeDateField testID={props.testID} class="min-h-5 min-w-14" withDate={props.withDate ?? false} value={props.value} onChange={(e) => props.onChange(e.value)} />
      </View>
    );
  }
  const at = () => new Date(props.value);
  const moved = (change: (date: Date) => void) => {
    const next = at();
    change(next);
    props.onChange(next.getTime());
  };
  const today = new Date();
  return (
    <View testID={props.testID} class="flex-row items-center gap-1.5">
      <If when={props.withDate}>
        <PopUpButton
          testID={`${props.testID}-day`}
          accessibilityLabel="选择日期"
          look="field"
          value={momentLabel(props.value).split(" ")[0]!}
          items={() =>
            Array.from({ length: DAYS_AHEAD }, (_, ahead) => {
              const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + ahead);
              return {
                label: momentLabel(day.getTime()).split(" ")[0]!,
                checked: day.toDateString() === at().toDateString(),
                onSelect: () => moved((d) => d.setFullYear(day.getFullYear(), day.getMonth(), day.getDate())),
              };
            })
          }
        />
      </If>
      <PopUpButton
        testID={`${props.testID}-hour`}
        accessibilityLabel="选择小时"
        look="field"
        value={String(at().getHours()).padStart(2, "0")}
        items={() =>
          Array.from({ length: 24 }, (_, hour) => ({
            label: clockLabel(hour, at().getMinutes()),
            checked: hour === at().getHours(),
            onSelect: () => moved((d) => d.setHours(hour)),
          }))
        }
      />
      <Text class="text-[13px] text-muted-foreground">:</Text>
      <PopUpButton
        testID={`${props.testID}-minute`}
        accessibilityLabel="选择分钟"
        look="field"
        value={String(at().getMinutes()).padStart(2, "0")}
        items={() =>
          MINUTES.map((minute) => ({
            label: `${String(minute).padStart(2, "0")} 分`,
            checked: minute === at().getMinutes(),
            onSelect: () => moved((d) => d.setMinutes(minute)),
          }))
        }
      />
    </View>
  );
}
