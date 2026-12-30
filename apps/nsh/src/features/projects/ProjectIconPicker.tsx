import { colorScheme, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { PROJECT_ICONS, type ProjectIcon } from "../../../../../packages/shared/src/protocol/project-icons";
import { t } from "../../i18n";
import { PROJECT_COLOR_LABELS, PROJECT_COLOR_NAMES, type ProjectColorName, projectColorValue } from "../../lib/project-colors";
import { appZoom } from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { Icon } from "../../ui/icons";
import { NativePopover } from "../../ui/primitives";
import { SearchField } from "../../ui/search-field";
import { FILL } from "../../ui/surface-tokens";

const SUGGESTED: readonly ProjectIcon[] = [
  "folder",
  "code",
  "terminal",
  "globe",
  "rocket",
  "book-open",
  "palette",
  "smartphone",
  "server",
  "database",
  "bot",
  "flask-conical",
  "chart-column",
  "lightbulb",
];

function IconGrid(props: { icons: readonly ProjectIcon[]; selected: ProjectIcon; tint?: string; onPick: (icon: ProjectIcon) => void }) {
  return (
    <View class="flex-row flex-wrap">
      <Each of={props.icons} key={(name) => name}>
        {(name) => (
          <Button
            testID={`project-icon-${name()}`}
            accessibilityLabel={name()}
            selected={props.selected === name()}
            onPress={() => props.onPick(name())}
            class={`h-9 w-9 items-center justify-center rounded-[9px] ${props.selected === name() ? FILL.selected : FILL.idle}`}
          >
            <Icon name={name()} size={16} tone="fg" color={props.tint} />
          </Button>
        )}
      </Each>
    </View>
  );
}

export function ProjectIconPicker(props: {
  icon: ProjectIcon;
  color: ProjectColorName | null;
  onIcon: (icon: ProjectIcon) => void;
  onColor: (color: ProjectColorName | null) => void;
}) {
  const open = signal(false);
  const query = signal("");
  const dark = () => colorScheme() === "dark";
  const tint = () => projectColorValue(props.color, dark());
  const matches = () => PROJECT_ICONS.filter((name) => name.includes(query().trim().toLowerCase()));
  return (
    <NativePopover
      testID="project-icon-popover"
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        if (!next) query.set("");
      }}
      zoom={appZoom()}
      width={284}
      fixedHeight={368}
      placement="bottom"
      align="end"
      offset={6}
      trigger={({ measure, toggle }) => (
        <Button
          testID="project-icon-btn"
          accessibilityLabel={t("projectIcon.triggerLabel")}
          onPress={toggle}
          class={`relative h-6 flex-row items-center gap-1 rounded-[6px] px-1.5 ${FILL.idle}`}
        >
          {measure}
          <Icon name={props.icon} size={16} tone="fg" color={tint()} />
          <Icon name="chevron-down" size={16} tone="muted" />
        </Button>
      )}
    >
      <View testID="project-icon-picker" class="flex-1 gap-3 p-4">
        <SearchField testID="project-icon-search" value={query()} onChange={(v) => query.set(v)} placeholder={t("projectIcon.searchPlaceholder")} />
        <View class="flex-row items-center justify-between">
          <Each of={[null, ...PROJECT_COLOR_NAMES]} key={(c) => c ?? "auto"}>
            {(color) => (
              <Button
                testID={`project-color-${color() ?? "auto"}`}
                accessibilityLabel={color() ? PROJECT_COLOR_LABELS[color()!] : t("projectIcon.defaultColor")}
                selected={props.color === color()}
                onPress={() => props.onColor(color())}
                class={`h-6 w-6 items-center justify-center rounded-full border-[1.5px] ${
                  props.color === color() ? "border-foreground/50" : "border-transparent hover:border-foreground/[0.18]"
                }`}
              >
                <View
                  class={`h-4 w-4 rounded-full ${color() ? "" : "bg-foreground"}`}
                  style={color() ? { backgroundColor: projectColorValue(color(), dark()) } : undefined}
                />
              </Button>
            )}
          </Each>
        </View>
        <AppScroll fadeEdges class="flex-1" contentClass="gap-2 pb-1">
          <If when={query().trim().length === 0}>
            <Text class="text-[12px] text-muted-foreground">{t("projectIcon.recommended")}</Text>
            <IconGrid icons={SUGGESTED} selected={props.icon} tint={tint()} onPick={props.onIcon} />
            <Text class="pt-1 text-[12px] text-muted-foreground">{t("projectIcon.allIcons")}</Text>
          </If>
          <IconGrid icons={matches()} selected={props.icon} tint={tint()} onPick={props.onIcon} />
          <If when={matches().length === 0}>
            <Text class="py-6 text-center text-[12px] text-muted-foreground">{t("projectIcon.emptyMatch")}</Text>
          </If>
        </AppScroll>
      </View>
    </NativePopover>
  );
}
