import { colorScheme, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { barTop, footRoom } from "../lib/phone";
import { projectColorValue } from "../lib/project-colors";
import { withLatinSpaces } from "../lib/task-standing";
import {
  activeTaskTodo,
  activeTodos,
  activeView,
  bootstrapData,
  closePhoneDrawer,
  connectionState,
  createProjectOpen,
  currentMachine,
  DEFAULT_PROJECT_GROUP,
  foldedGroups,
  groupedProjects,
  openSettings,
  searchOpen,
  selectView,
  sessionsSheetOpen,
  tasksBySection,
  todosForProject,
  toggleGroupFold,
} from "../store/app-store";
import { AccountFace } from "../ui/account-face";
import { AppScroll } from "../ui/app-scroll";
import { FoldChevron } from "../ui/fold-chevron";
import { CairnMark, Icon, machineIconName, projectIconName } from "../ui/icons";
import { GlassCircleButton, StatusDot } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";
import { openTask } from "../ui/task-menu";

const HIT_PX = 44;

export function PhoneDrawer(props: { width: number }) {
  const dark = () => colorScheme() === "dark";
  const user = () => bootstrapData()?.user;
  const userName = () => user()?.displayName ?? user()?.name ?? user()?.email ?? "Cairn";
  const userEmail = () => user()?.email ?? "";
  const isCoord = () => activeView().kind === "coordinator";
  const coordinatorTodos = () => activeTodos().filter((item) => !item.projectId);
  const groups = () => groupedProjects().filter((group) => group.projects.length > 0);
  const waitingProjectIds = () =>
    new Set(
      (tasksBySection().find((section) => section.id === "needs_input")?.items ?? [])
        .map((item) => item.projectId)
        .filter((id): id is string => Boolean(id)),
    );
  const drawerBg = () => (dark() ? "#000000" : "#F5F5F7");
  const primaryInk = () => (dark() ? "#FFFFFF" : "#111113");
  const secondaryInk = () => (dark() ? "#A1A1A6" : "#636366");
  const hairlineColor = () => (dark() ? "#2C2C2E" : "#D1D1D6");

  const openCoordinator = () => {
    closePhoneDrawer();
    selectView({ kind: "coordinator" });
  };

  const openCoordinatorTask = (todo: ReturnType<typeof coordinatorTodos>[number]) => {
    closePhoneDrawer();
    openTask(todo);
  };

  const openRunners = () => {
    closePhoneDrawer();
    sessionsSheetOpen.set(true);
  };

  const openSearch = () => {
    closePhoneDrawer();
    searchOpen.set("tasks");
  };

  const openProject = (projectId: string) => {
    closePhoneDrawer();
    selectView({ kind: "project", projectId });
  };

  const openAllThreads = () => {
    closePhoneDrawer();
    searchOpen.set("all");
  };

  const openNewFolder = () => {
    closePhoneDrawer();
    createProjectOpen.set(true);
  };

  const openAccountSettings = () => {
    closePhoneDrawer();
    openSettings();
  };

  const openUsageSettings = () => {
    closePhoneDrawer();
    openSettings("usage");
  };

  return (
    <View
      testID="phone-drawer"
      style={{
        width: props.width,
        backgroundColor: drawerBg(),
        borderRightWidth: 0.5,
        borderRightColor: hairlineColor(),
        paddingTop: barTop() + 8,
      }}
      class="h-full shrink-0 flex-col"
    >
      <View class="flex-row items-center justify-between px-3 pb-2">
        <GlassCircleButton
          testID="phone-drawer-close-btn"
          icon="sidebar-left"
          accessibilityLabel={t("phone.drawerClose")}
          size={HIT_PX}
          onPress={closePhoneDrawer}
        />
        <View class="flex-row items-center gap-2">
          <GlassCircleButton
            testID="phone-drawer-runners-btn"
            icon={machineIconName(currentMachine())}
            accessibilityLabel={t("sidebar.viewRunners")}
            size={HIT_PX}
            onPress={openRunners}
          />
          <GlassCircleButton
            testID="phone-drawer-search-btn"
            icon="search"
            accessibilityLabel={t("sidebar.searchLabel")}
            size={HIT_PX}
            onPress={openSearch}
          />
        </View>
      </View>

      <AppScroll testID="phone-drawer-scroll" class="flex-1" contentClass="px-2 pb-4 gap-1">
        <View class="gap-0.5">
          <Button
            testID="phone-drawer-coordinator"
            accessibilityLabel="Coordinator"
            onPress={openCoordinator}
            class={`min-h-[44px] flex-row items-center gap-2.5 rounded-[12px] px-3 ${
              isCoord() ? FILL.selected : FILL.idle
            }`}
          >
            <CairnMark size={16} tone="fg" />
            <Text
              class="min-w-0 flex-1 text-[15px] font-medium"
              style={{ color: primaryInk(), numberOfLines: 1 }}
            >
              Coordinator
            </Text>
            <If when={connectionState() === "error"}>
              <StatusDot tone="error" size={6} />
            </If>
          </Button>
          <If when={coordinatorTodos().length > 0}>
            <View class="gap-0.5 pl-4">
              <Each of={coordinatorTodos()} key={(w) => w.id}>
                {(w) => {
                  const selected = () => activeTaskTodo()?.id === w().id;
                  return (
                    <Button
                      testID={`phone-drawer-worker-${w().id}`}
                      accessibilityLabel={w().title}
                      onPress={() => openCoordinatorTask(w())}
                      class={`min-h-[44px] flex-row items-center gap-2 rounded-[12px] px-3 ${
                        selected() ? FILL.selected : FILL.idle
                      }`}
                    >
                      <Text
                        class="min-w-0 flex-1 text-[14px]"
                        style={{ color: secondaryInk(), numberOfLines: 1 }}
                      >
                        {withLatinSpaces(w().title)}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>

        <Each of={groups()} key={(g) => g.name}>
          {(group) => {
            const folded = () => Boolean(foldedGroups()[group().name]);
            const isDefault = () => group().name === DEFAULT_PROJECT_GROUP;
            const groupLabel = () => (isDefault() ? t("settings.nav.projects") : group().name);
            return (
              <View testID={`phone-drawer-group-${group().name}`} class="gap-0.5">
                <View class="min-h-[44px] flex-row items-center pl-2 pr-1">
                  <Button
                    testID={`phone-drawer-group-toggle-${group().name}`}
                    accessibilityLabel={groupLabel()}
                    onPress={() => toggleGroupFold(group().name)}
                    class="min-h-[44px] min-w-0 flex-1 flex-row items-center gap-1.5 rounded-[12px] px-1.5 active:bg-foreground/[0.06]"
                  >
                    <Text
                      class="min-w-0 shrink text-[13px] font-medium"
                      style={{ color: secondaryInk(), numberOfLines: 1 }}
                    >
                      {groupLabel()}
                    </Text>
                    <FoldChevron open={!folded()} size={16} />
                  </Button>
                  <Button
                    testID={`phone-drawer-group-new-${group().name}`}
                    accessibilityLabel={t("phone.newInGroup")}
                    onPress={openNewFolder}
                    class="items-center justify-center rounded-full active:bg-foreground/[0.08]"
                    style={{ width: HIT_PX, height: HIT_PX }}
                  >
                    <Icon name="plus" size={16} color={secondaryInk()} />
                  </Button>
                </View>

                <If when={!folded()}>
                  <Each of={group().projects} key={(p) => p.id}>
                    {(project) => {
                      const count = () => todosForProject(project().id).length;
                      const isSelected = () => {
                        const v = activeView();
                        return v.kind === "project" && v.projectId === project().id;
                      };
                      return (
                        <Button
                          testID={`phone-drawer-project-${project().id}`}
                          accessibilityLabel={project().name}
                          onPress={() => openProject(project().id)}
                          class={`min-h-[44px] flex-row items-center gap-2.5 rounded-[12px] pl-4 pr-3 ${
                            isSelected() ? FILL.selected : "active:bg-foreground/[0.06]"
                          }`}
                        >
                          <Icon
                            name={projectIconName(project().icon, project().name)}
                            size={16}
                            color={projectColorValue(project().color, dark())}
                            tone="muted"
                          />
                          <Text
                            class="min-w-0 flex-1 text-[15px]"
                            style={{ color: primaryInk(), numberOfLines: 1 }}
                          >
                            {project().name}
                          </Text>
                          <If when={waitingProjectIds().has(project().id)}>
                            <StatusDot tone="waiting" size={6} />
                          </If>
                          <If when={count() > 0}>
                            <Text
                              class="text-[12px] font-medium tabular-nums"
                              style={{ color: secondaryInk(), numberOfLines: 1 }}
                            >
                              {count()}
                            </Text>
                          </If>
                        </Button>
                      );
                    }}
                  </Each>
                </If>
              </View>
            );
          }}
        </Each>

        <Button
          testID="phone-drawer-all-threads"
          accessibilityLabel={t("phone.allThreads")}
          onPress={openAllThreads}
          class="min-h-[44px] flex-row items-center justify-between rounded-[12px] pl-4 pr-3 active:bg-foreground/[0.06]"
        >
          <Text class="text-[15px]" style={{ color: secondaryInk(), numberOfLines: 1 }}>
            {t("phone.allThreads")}
          </Text>
          <View testID="phone-drawer-all-threads-chevron" class="h-5 w-5 items-center justify-center">
            <Icon name="forward" size={18} color={secondaryInk()} />
          </View>
        </Button>

        <Button
          testID="phone-drawer-new-folder"
          accessibilityLabel={t("phone.newFolder")}
          onPress={openNewFolder}
          class="mt-1 min-h-[44px] flex-row items-center gap-2.5 rounded-[12px] px-3 active:bg-foreground/[0.06]"
        >
          <Icon name="plus" size={16} color={secondaryInk()} />
          <Text class="text-[15px] font-medium" style={{ color: primaryInk(), numberOfLines: 1 }}>
            {t("phone.newFolder")}
          </Text>
        </Button>
      </AppScroll>

      <View
        style={{
          borderTopWidth: 0.5,
          borderTopColor: hairlineColor(),
          paddingBottom: Math.max(10, footRoom()),
        }}
        class="flex-row items-center gap-1 px-3 pt-2"
      >
        <Button
          testID="open-settings-btn"
          accessibilityLabel={t("phone.settings")}
          onPress={openAccountSettings}
          class="min-h-[48px] min-w-0 flex-1 flex-row items-center gap-3 rounded-[14px] px-2 active:bg-foreground/[0.06]"
        >
          <AccountFace name={userName()} picture={user()?.avatarUrl} size={32} />
          <View class="min-w-0 flex-1 gap-0.5">
            <Text
              class="text-[15px] font-medium"
              style={{ color: primaryInk(), numberOfLines: 1 }}
            >
              {userName()}
            </Text>
            <If when={userEmail() && userEmail() !== userName()}>
              <Text
                class="text-[12px]"
                style={{ color: secondaryInk(), numberOfLines: 1 }}
              >
                {userEmail()}
              </Text>
            </If>
          </View>
        </Button>
        <Button
          testID="phone-drawer-usage-btn"
          accessibilityLabel={t("sidebar.usage")}
          onPress={openUsageSettings}
          class="items-center justify-center rounded-full active:bg-foreground/[0.08]"
          style={{ width: HIT_PX, height: HIT_PX }}
        >
          <Icon name="bar-chart" size={16} color={secondaryInk()} />
        </Button>
      </View>
    </View>
  );
}
