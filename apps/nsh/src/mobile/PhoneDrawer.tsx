import { colorScheme, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { barTop, footRoom } from "../lib/phone";
import { projectColorValue } from "../lib/project-colors";
import { rowDetail, withLatinSpaces } from "../lib/task-standing";
import {
  bootstrapData,
  closePhoneDrawer,
  createProjectOpen,
  foldedGroups,
  groupedProjects,
  openSettings,
  searchOpen,
  selectView,
  tasksBySection,
  todosForProject,
  toggleGroupFold,
} from "../store/app-store";
import { AccountFace } from "../ui/account-face";
import { AppScroll } from "../ui/app-scroll";
import { FoldChevron } from "../ui/fold-chevron";
import { CairnMark, Icon, projectIconName } from "../ui/icons";
import { openTask } from "../ui/task-menu";

const ACTIVE_SECTION_IDS = new Set(["working", "needs_input", "failed"]);
const HIT_PX = 44;
const BRAND_ACCENT = "#EC7F59";
const BRAND_BADGE_BG = "#D66848";

export function PhoneDrawer(props: { width: number }) {
  const dark = () => colorScheme() === "dark";
  const user = () => bootstrapData()?.user;
  const userName = () => user()?.displayName ?? user()?.name ?? user()?.email ?? "Cairn";
  const userEmail = () => user()?.email ?? "";
  const projectName = (id?: string | null) => bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "";
  const activeTask = () => {
    for (const section of tasksBySection()) {
      if (ACTIVE_SECTION_IDS.has(section.id) && section.items.length > 0) {
        return section.items[0] ?? null;
      }
    }
    return null;
  };
  const groups = () => groupedProjects().filter((group) => group.projects.length > 0);
  const drawerBg = () => (dark() ? "#000000" : "#F5F5F7");
  const cardBg = () => (dark() ? "#2C2C2E" : "#E8E8ED");
  const primaryInk = () => (dark() ? "#FFFFFF" : "#111113");
  const secondaryInk = () => (dark() ? "#A1A1A6" : "#636366");
  const hairlineColor = () => (dark() ? "#2C2C2E" : "#D1D1D6");

  const openActive = () => {
    const task = activeTask();
    closePhoneDrawer();
    if (task) openTask(task);
    else selectView({ kind: "coordinator" });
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

  return (
    <View
      testID="phone-drawer"
      style={{
        width: props.width,
        backgroundColor: drawerBg(),
        paddingTop: barTop() + 10,
      }}
      class="h-full shrink-0 flex-col"
    >
      <View testID="phone-drawer-brand" class="min-h-[48px] flex-row items-center gap-3 px-4 pb-3">
        <View
          class="h-8 w-8 shrink-0 items-center justify-center rounded-full"
          style={{ backgroundColor: BRAND_BADGE_BG }}
        >
          <CairnMark size={17} tone="primary-fg" />
        </View>
        <Text
          class="min-w-0 flex-1 text-[20px] font-semibold tracking-[-0.2px]"
          style={{ color: primaryInk(), numberOfLines: 1 }}
        >
          Cairn
        </Text>
      </View>

      <View class="px-3 pb-3">
        <View
          testID="phone-drawer-active-card"
          role="button"
          accessibilityLabel={activeTask()?.title ?? t("phone.coordinatorActive")}
          onPress={openActive}
          class="min-h-[68px] flex-row items-center gap-3 rounded-[18px] px-3.5 py-3 active:opacity-80"
          style={{ backgroundColor: cardBg(), borderCurve: "continuous" }}
        >
          <View
            class="h-9 w-9 shrink-0 items-center justify-center rounded-full"
            style={{ backgroundColor: "rgba(236, 127, 89, 0.18)" }}
          >
            <Icon name="sparkles" size={18} color={BRAND_ACCENT} />
          </View>
          <View class="min-w-0 flex-1 gap-0.5">
            <Text
              class="text-[15px] font-semibold"
              style={{ color: primaryInk(), numberOfLines: 1 }}
            >
              {activeTask() ? withLatinSpaces(activeTask()!.title) : t("phone.coordinatorActive")}
            </Text>
            <Text
              class="text-[13px] tabular-nums"
              style={{ color: secondaryInk(), numberOfLines: 1 }}
            >
              {activeTask()
                ? withLatinSpaces(rowDetail(activeTask()!, projectName(activeTask()!.projectId)))
                : t("phone.coordinatorDetail")}
            </Text>
          </View>
        </View>
      </View>

      <AppScroll testID="phone-drawer-scroll" class="flex-1" contentClass="px-2 pb-4 gap-0.5">
        <Each of={groups()} key={(g) => g.name}>
          {(group) => {
            const folded = () => Boolean(foldedGroups()[group().name]);
            return (
              <View testID={`phone-drawer-group-${group().name}`} class="gap-0.5">
                <View class="min-h-[44px] flex-row items-center pl-2 pr-1">
                  <View
                    testID={`phone-drawer-group-toggle-${group().name}`}
                    role="button"
                    accessibilityLabel={group().name}
                    onPress={() => toggleGroupFold(group().name)}
                    class="min-h-[44px] min-w-0 flex-1 flex-row items-center gap-2.5 rounded-[12px] px-1 active:bg-foreground/[0.06]"
                  >
                    <Icon name={folded() ? "folder" : "folder-open"} size={16} color={secondaryInk()} />
                    <Text
                      class="min-w-0 shrink text-[15px] font-medium"
                      style={{ color: primaryInk(), numberOfLines: 1 }}
                    >
                      {group().name}
                    </Text>
                    <FoldChevron open={!folded()} size={12} />
                  </View>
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
                      return (
                        <View
                          testID={`phone-drawer-project-${project().id}`}
                          role="button"
                          accessibilityLabel={project().name}
                          onPress={() => openProject(project().id)}
                          class="min-h-[44px] flex-row items-center gap-2.5 rounded-[12px] pl-6 pr-3 active:bg-foreground/[0.06]"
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
                          <If when={count() > 0}>
                            <Text
                              class="text-[12px] font-medium tabular-nums"
                              style={{ color: secondaryInk(), numberOfLines: 1 }}
                            >
                              {count()}
                            </Text>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>
              </View>
            );
          }}
        </Each>

        <View
          testID="phone-drawer-all-threads"
          role="button"
          accessibilityLabel={t("phone.allThreads")}
          onPress={openAllThreads}
          class="min-h-[44px] flex-row items-center justify-between rounded-[12px] pl-6 pr-3 active:bg-foreground/[0.06]"
        >
          <Text class="text-[15px]" style={{ color: secondaryInk(), numberOfLines: 1 }}>
            {t("phone.allThreads")}
          </Text>
          <Icon name="forward" size={12} color={secondaryInk()} />
        </View>

        <View
          testID="phone-drawer-new-folder"
          role="button"
          accessibilityLabel={t("phone.newFolder")}
          onPress={openNewFolder}
          class="mt-1 min-h-[44px] flex-row items-center gap-2.5 rounded-[12px] px-3 active:bg-foreground/[0.06]"
        >
          <Icon name="plus" size={16} color={secondaryInk()} />
          <Text class="text-[15px] font-medium" style={{ color: primaryInk(), numberOfLines: 1 }}>
            {t("phone.newFolder")}
          </Text>
        </View>
      </AppScroll>

      <View
        style={{
          borderTopWidth: 0.5,
          borderTopColor: hairlineColor(),
          paddingBottom: Math.max(10, footRoom()),
        }}
        class="px-3 pt-2"
      >
        <View
          testID="open-settings-btn"
          role="button"
          accessibilityLabel={t("phone.settings")}
          onPress={openAccountSettings}
          class="min-h-[52px] flex-row items-center gap-3 rounded-[14px] px-2 active:bg-foreground/[0.06]"
        >
          <AccountFace name={userName()} picture={user()?.avatarUrl} size={34} />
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
          <Icon name="settings" size={16} color={secondaryInk()} />
        </View>
      </View>
    </View>
  );
}
