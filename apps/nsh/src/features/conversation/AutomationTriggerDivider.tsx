import type { AutomationTriggerNotice } from "../../lib/format";
import { Text } from "nsh";
import { Button } from "nsh/base";
import { automationTitle, describeSchedule } from "../../lib/automation-cadence";
import { openAutomationSettings, schedules } from "../../store/app-store";
import { EventDivider } from "../../ui/event-divider";
import { Icon } from "../../ui/icons";
import { FILL } from "../../ui/surface-tokens";

export function AutomationTriggerDivider(props: {
  id: string;
  trigger: AutomationTriggerNotice;
  onOpen?: (scheduleId: string) => void;
}) {
  const live = () => schedules().find((s) => s.id === props.trigger.scheduleId) ?? null;
  const displayName = () => {
    const found = live();
    return (found ? automationTitle(found.prompt) : "") || props.trigger.name;
  };
  const displayRule = () => {
    const found = live();
    return (found ? describeSchedule(found) : "") || props.trigger.rule;
  };
  const handleOpen = () => {
    if (props.onOpen) props.onOpen(props.trigger.scheduleId);
    else openAutomationSettings(props.trigger.scheduleId);
  };

  return (
    <EventDivider testID={`automation-trigger-${props.id}`}>
      <Button
        testID={`automation-trigger-open-${props.trigger.scheduleId}`}
        onPress={handleOpen}
        style={{ borderCurve: "continuous", cursor: "default" }}
        class={`flex-row items-center gap-1.5 rounded-[7px] px-2 py-0.5 ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <Icon name="clock" size={12} tone="muted" />
        <Text class="text-[12px] font-medium text-foreground">{displayName()}</Text>
        <If when={displayRule().length > 0}>
          <Text class="text-[12px] text-muted-foreground">{`· ${displayRule()}`}</Text>
        </If>
      </Button>
    </EventDivider>
  );
}
