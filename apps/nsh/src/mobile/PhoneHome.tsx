import { colorScheme, Text, View } from "nsh";
import { Button } from "nsh/base";
import { DiskCard } from "../components/DiskCard";
import { signOf } from "../components/TaskGroup";
import { UpdatedNotice } from "../components/UpdatedNotice";
import { t } from "../i18n";
import { footRoom } from "../lib/phone";
import { projectColorValue } from "../lib/project-colors";
import { rowDetail, taskTone, withLatinSpaces } from "../lib/task-standing";
import {
  bootstrapData,
  createProjectOpen,
  groupedProjects,
  openPhoneDrawer,
  phoneRootTab,
  searchOpen,
  selectView,
  sessionsSheetOpen,
  tasksBySection,
  todosForProject,
} from "../store/app-store";
import { CairnMark, EngineMark, hasEngineMark, Icon, projectIconName } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { GlassCircleButton, StatusDot } from "../ui/primitives";
import { StateSign } from "../ui/state-sign";
import { phoneCanvasStyle } from "../ui/surface-tokens";
import { openTask, openTaskMenu } from "../ui/task-menu";
import { TopBar, TopBarScroll } from "../ui/top-bar";
import { openPhoneMake } from "./phone-nav";
import { PHONE_DOCK_GAP_PX, PHONE_DOCK_PX } from "./PhoneTabDock";
import { PhoneTabs } from "./PhoneTabs";
import { PhoneListRow, PhoneSectionHeading, PhoneTasks } from "./PhoneTasks";

const HOME_SECTIONS = new Set(["failed", "needs_input", "working", "up_next"]);
const BUTTON_PX = 44;

export function PhoneHome() {
  const projectName = (id?: string | null) => bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "";
  const sections = () => tasksBySection().filter((section) => HOME_SECTIONS.has(section.id));
  const groups = () => groupedProjects().filter((group) => group.projects.length > 0);
  const tab = () => phoneRootTab();
  const dockFoot = () => PHONE_DOCK_PX + Math.max(PHONE_DOCK_GAP_PX, footRoom());

  return (
    <View testID="phone-home" class="flex-1 bg-background" style={phoneCanvasStyle()}>
      <If when={tab() === "tasks"}>
        <View testID="phone-tab-view-tasks" class="flex-1">
          <PhoneTasks bottomInset={dockFoot()} />
        </View>
      </If>
      <If when={tab() === "tabs"}>
        <View testID="phone-tab-view-tabs" class="flex-1">
          <PhoneTabs bottomInset={dockFoot()} />
        </View>
      </If>
      <If when={tab() === "chat"}>
        <TopBar>
          <View class="flex-1 flex-row items-center justify-between px-1">
            <GlassCircleButton
              testID="phone-drawer-btn"
              icon="menu-lines"
              accessibilityLabel={t("phone.drawer")}
              size={BUTTON_PX}
              onPress={() => openPhoneDrawer()}
            />
            <View class="flex-row gap-2">
              <GlassCircleButton
                testID="nav-make"
                icon="layers"
                accessibilityLabel={t("phoneMake.title")}
                size={BUTTON_PX}
                onPress={openPhoneMake}
              />
              <GlassCircleButton
                testID="phone-sessions"
                icon="laptop"
                accessibilityLabel={t("phoneSessions.title")}
                size={BUTTON_PX}
                onPress={() => sessionsSheetOpen.set(true)}
              />
              <GlassCircleButton
                testID="phone-search"
                icon="search"
                accessibilityLabel={t("phone.search")}
                size={BUTTON_PX}
                onPress={() => searchOpen.set("all")}
              />
              <GlassCircleButton
                testID="project-new"
                icon="plus"
                accessibilityLabel={t("phone.newProject")}
                size={BUTTON_PX}
                onPress={() => createProjectOpen.set(true)}
              />
            </View>
          </View>
        </TopBar>
        <TopBarScroll
          testID="phone-home-scroll"
          surface="background"
          solidFoot
          foot={dockFoot()}
          contentClass="px-3 pt-2 gap-1"
          contentStyle={{ paddingBottom: PHONE_DOCK_PX + footRoom() + 28 }}
        >
          <If when={tab() === "chat"}>
            <View testID="phone-tab-view-chat" class="gap-1">
              <PhoneListRow
                testID="nav-coordinator"
                icon={<CairnMark size={22} tone="fg" />}
                title="Coordinator"
                detail={t("phone.coordinatorDetail")}
                onPress={() => selectView({ kind: "coordinator" })}
              />
              <If when={!bootstrapData()}>
                <SkeletonRows label={t("phone.loading")} />
              </If>
              <UpdatedNotice />
              <DiskCard />
              <Each of={sections()} key={(s) => s.id}>
                {(section) => (
                  <View testID={`phone-tasks-${section().id}`}>
                    <PhoneSectionHeading label={section().label} />
                    <Each of={section().items} key={(item) => item.id}>
                      {(task) => (
                        <PhoneListRow
                          testID={`worker-row-${task().id}`}
                          icon={
                            hasEngineMark(task().execution?.runtime) ? (
                              <EngineMark runtime={task().execution?.runtime} size={20} />
                            ) : (
                              <StatusDot tone={taskTone(task())} size={8} />
                            )
                          }
                          title={withLatinSpaces(task().title)}
                          detail={withLatinSpaces(rowDetail(task(), projectName(task().projectId)))}
                          trailing={<StateSign state={signOf(task()).state} tone={signOf(task()).tone} />}
                          onPress={() => openTask(task())}
                          onHold={() => openTaskMenu(task())}
                        />
                      )}
                    </Each>
                  </View>
                )}
              </Each>
              <Each of={groups()} key={(g) => g.name}>
                {(group) => (
                  <View>
                    <PhoneSectionHeading label={group().name} />
                    <Each of={group().projects} key={(p) => p.id}>
                      {(project) => (
                        <PhoneListRow
                          testID={`project-open-${project().id}`}
                          icon={
                            <Icon
                              name={projectIconName(project().icon, project().name)}
                              size={18}
                              color={projectColorValue(project().color, colorScheme() === "dark")}
                            />
                          }
                          title={project().name}
                          trailing={
                            <Text class="text-[13px] text-muted-foreground tabular-nums">
                              {todosForProject(project().id).length || ""}
                            </Text>
                          }
                          onPress={() => selectView({ kind: "project", projectId: project().id })}
                        />
                      )}
                    </Each>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </TopBarScroll>
      </If>
    </View>
  );
}
