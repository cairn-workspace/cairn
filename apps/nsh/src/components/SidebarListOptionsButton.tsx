import { View } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { t } from "../i18n";
import {
  isDefaultSidebarListOptions,
  SIDEBAR_HIDE_FINISHED_OPTIONS,
  SIDEBAR_TASK_STATES,
  type SidebarHideFinishedDays,
  type SidebarTaskState,
} from "../lib/sidebar-list-options";
import {
  activeProjects,
  openNativeMenu,
  resetSidebarListOptions,
  setSidebarGroupBy,
  setSidebarHideFinishedAfterDays,
  setSidebarProjectFilter,
  sidebarListOptions,
  toggleSidebarStateFilter,
} from "../store/app-store";
import { Icon } from "../ui/icons";
import { NativePressButton } from "../ui/primitives";
import { NativeTooltip } from "../ui/native-tooltip";

function stateLabel(state: SidebarTaskState): string {
  switch (state) {
    case "needs_input":
      return t("sidebarOptions.stateNeedsInput");
    case "working":
      return t("sidebarOptions.stateWorking");
    case "failed":
      return t("sidebarOptions.stateFailed");
    case "up_next":
      return t("sidebarOptions.stateUpNext");
    case "resolved":
      return t("sidebarOptions.stateResolved");
  }
}

function hideFinishedLabel(days: SidebarHideFinishedDays): string {
  if (days === 0) return t("sidebarOptions.hideNever");
  return t("sidebarOptions.hideAfterDays", { days });
}

export function SidebarListOptionsButton() {
  const isCustom = () => !isDefaultSidebarListOptions(sidebarListOptions());

  const openMenu = () => {
    const opts = sidebarListOptions();
    const projects = activeProjects();
    const groupBySubmenu: MenuItem[] = [
      {
        label: t("sidebarOptions.groupProject"),
        checked: opts.groupBy === "project",
        onSelect: () => setSidebarGroupBy("project"),
      },
      {
        label: t("sidebarOptions.groupStatus"),
        checked: opts.groupBy === "status",
        onSelect: () => setSidebarGroupBy("status"),
      },
      {
        label: t("sidebarOptions.groupNone"),
        checked: opts.groupBy === "none",
        onSelect: () => setSidebarGroupBy("none"),
      },
    ];
    const projectSubmenu: MenuItem[] = [
      {
        label: t("sidebarOptions.allProjects"),
        checked: opts.projectId === null,
        onSelect: () => setSidebarProjectFilter(null),
      },
      ...(projects.length > 0 ? [{ type: "separator" as const }] : []),
      ...projects.map((p) => ({
        label: p.name,
        checked: opts.projectId === p.id,
        onSelect: () => setSidebarProjectFilter(p.id),
      })),
    ];
    const statesSubmenu: MenuItem[] = SIDEBAR_TASK_STATES.map((state) => ({
      label: stateLabel(state),
      checked: opts.states.includes(state),
      onSelect: () => toggleSidebarStateFilter(state),
    }));
    const hideFinishedSubmenu: MenuItem[] = SIDEBAR_HIDE_FINISHED_OPTIONS.map((days) => ({
      label: hideFinishedLabel(days),
      checked: opts.hideFinishedAfterDays === days,
      onSelect: () => setSidebarHideFinishedAfterDays(days),
    }));

    openNativeMenu([
      { label: t("sidebarOptions.groupBy"), symbol: "rectangle.3.group", submenu: groupBySubmenu },
      { label: t("sidebarOptions.filterProject"), symbol: "folder", submenu: projectSubmenu },
      { label: t("sidebarOptions.showStates"), symbol: "checklist", submenu: statesSubmenu },
      { label: t("sidebarOptions.hideFinished"), symbol: "clock", submenu: hideFinishedSubmenu },
      { type: "separator" },
      {
        label: t("sidebarOptions.reset"),
        symbol: "arrow.counterclockwise",
        disabled: !isCustom(),
        onSelect: () => resetSidebarListOptions(),
      },
    ]);
  };

  return (
    <NativeTooltip text={t("sidebarOptions.tooltip")} placement="top" testID="tooltip-list-options">
      <NativePressButton
        testID="sidebar-list-options-btn"
        accessibilityLabel={t("sidebarOptions.tooltip")}
        onPress={openMenu}
        class="relative h-8 w-8 shrink-0 rounded-full items-center justify-center"
      >
        <Icon name="list-filter" size={16} tone={isCustom() ? "accent" : "muted"} />
        <If when={isCustom()}>
          <View
            testID="sidebar-list-options-active-dot"
            style={{ position: "absolute", right: 5, top: 5, width: 5, height: 5 }}
            class="rounded-full bg-accent"
          />
        </If>
      </NativePressButton>
    </NativeTooltip>
  );
}
