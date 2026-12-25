import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import type { StartSuggestion } from "../lib/start-suggestions";
import { joinWords, withLatinSpaces } from "../lib/task-standing";
import { Icon } from "../ui/icons";
import { FILL } from "../ui/surface-tokens";
import { DISPLAY_HEADING, opticalCenterStyle } from "../ui/typography-tokens";

const HEADING_GAP = 14;

export function startLift(paneHeight: number, dockHeight: number): number {
  return Math.max(0, Math.round((paneHeight - dockHeight) / 2));
}

export function StartPage(props: {
  projectName: string | null;
  lift: number;
  dockHeight: number;
  suggestions: readonly StartSuggestion[];
  onPick: (suggestion: StartSuggestion) => void;
}) {
  return (
    <View testID="start-page" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "box-none" }}>
      <Text
        class={`px-10 text-center ${DISPLAY_HEADING.greeting} text-foreground`}
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: props.lift + props.dockHeight + HEADING_GAP,
          numberOfLines: 2,
          ...opticalCenterStyle(
            props.projectName === null ? t("startPage.greeting") : joinWords(t("startPage.projectGreeting"), props.projectName),
            28,
          ),
        }}
      >
        {props.projectName === null ? t("startPage.greeting") : joinWords(t("startPage.projectGreeting"), props.projectName)}
      </Text>
      <View class="items-center px-10" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: props.lift, pointerEvents: "box-none" }}>
        <View class="items-center gap-0.5 pt-1">
          <Each of={props.suggestions} key={(s) => s.id}>
            {(s) => (
              <Button
                testID={`start-suggestion-${s().id}`}
                onPress={() => props.onPick(s())}
                style={{ borderCurve: "continuous" }}
                class={`h-8 max-w-[480px] flex-row items-center gap-2 rounded-[10px] px-2.5 active:bg-foreground/[0.14] ${FILL.idle}`}
              >
                <Icon name={s().icon} size={16} tone="muted" />
                <Text class="min-w-0 shrink text-[14px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {withLatinSpaces(s().label)}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}
