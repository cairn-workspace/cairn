import { colorScheme, type JSX, Text, View } from "nsh";
import { t } from "../i18n";
import { Button } from "nsh/base";
import { DiskCard } from "../components/DiskCard";
import { ArtifactFileCard } from "../components/MessageAttachments";
import { UpdatedNotice } from "../components/UpdatedNotice";
import { signOf } from "../components/TaskGroup";
import { footRoom } from "../lib/phone";
import { projectColorValue } from "../lib/project-colors";
import { rowDetail, taskTone, withLatinSpaces } from "../lib/task-standing";
import { artifacts, bootstrapData, createProjectOpen, groupedProjects, openSettings, phoneRootTab, searchOpen, selectView, sessionsSheetOpen, tasksBySection, todosForProject } from "../store/app-store";
import { AccountFace } from "../ui/account-face";
import { CairnMark, EngineMark, hasEngineMark, Icon, projectIconName } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { GlassCircleButton, StatusDot } from "../ui/primitives";
import { StateSign } from "../ui/state-sign";
import { phoneCanvasStyle } from "../ui/surface-tokens";
import { openTask, openTaskMenu } from "../ui/task-menu";
import { TopBar, TopBarScroll } from "../ui/top-bar";
import { openPhoneMake } from "./phone-nav";
import { PHONE_DOCK_GAP_PX, PHONE_DOCK_PX } from "./PhoneTabDock";

const HOME_SECTIONS = new Set(["failed", "needs_input", "working", "up_next"]);
const BUTTON_PX = 44;

function HomeRow(props: {
  testID: string;
  icon: JSX.Element;
  title: string;
  detail?: string;
  trailing?: JSX.Element;
  onPress: () => void;
  onHold?: () => void;
}) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.title}
      onPress={props.onPress}
      onLongPress={props.onHold}
      class="min-h-[56px] flex-row items-center gap-3 rounded-[14px] px-2 py-2 active:bg-foreground/[0.06]"
    >
      <View class="w-7 shrink-0 items-center">{props.icon}</View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[15px] text-foreground" style={{ numberOfLines: 1 }}>
          {props.title}
        </Text>
        <If when={props.detail}>
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.detail}
          </Text>
        </If>
      </View>
      {props.trailing}
    </View>
  );
}

function Heading(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="h-9 flex-row items-end justify-between px-2 pb-1">
      <Text class="text-[13px] text-muted-foreground">{props.label}</Text>
      {props.children}
    </View>
  );
}

function TaskSectionList(props: {
  sections: () => ReturnType<typeof tasksBySection>;
  projectName: (id?: string | null) => string;
  sectionPrefix: string;
  rowPrefix: string;
}) {
  return (
    <Each of={props.sections()} key={(s) => s.id}>
      {(section) => (
        <View testID={`${props.sectionPrefix}-${section().id}`}>
          <Heading label={section().label} />
          <Each of={section().items} key={(item) => item.id}>
            {(task) => (
              <HomeRow
                testID={`${props.rowPrefix}-${task().id}`}
                icon={hasEngineMark(task().execution?.runtime) ? <EngineMark runtime={task().execution?.runtime} size={20} /> : <StatusDot tone={taskTone(task())} size={8} />}
                title={withLatinSpaces(task().title)}
                detail={withLatinSpaces(rowDetail(task(), props.projectName(task().projectId)))}
                trailing={<StateSign state={signOf(task()).state} tone={signOf(task()).tone} />}
                onPress={() => openTask(task())}
                onHold={() => openTaskMenu(task())}
              />
            )}
          </Each>
        </View>
      )}
    </Each>
  );
}

export function PhoneHome() {
  const user = () => bootstrapData()?.user;
  const userName = () => user()?.displayName ?? user()?.name ?? user()?.email ?? "Cairn";
  const projectName = (id?: string | null) => bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "";
  const sections = () => tasksBySection().filter((section) => HOME_SECTIONS.has(section.id));
  const groups = () => groupedProjects().filter((group) => group.projects.length > 0);
  const tab = () => phoneRootTab();
  const makeItems = () => artifacts();
  return (
    <View testID="phone-home" class="flex-1 bg-background" style={phoneCanvasStyle()}>
      <TopBar>
        <View class="flex-1 flex-row items-center justify-between px-1">
          <Button testID="open-settings-btn" accessibilityLabel={t("phone.settings")} onPress={() => openSettings()} class="items-center justify-center" style={{ width: BUTTON_PX, height: BUTTON_PX }}>
            <AccountFace name={userName()} picture={user()?.avatarUrl} size={34} />
          </Button>
          <View class="flex-row gap-2">
            <GlassCircleButton testID="nav-make" icon="layers" accessibilityLabel={t("phoneMake.title")} size={BUTTON_PX} onPress={openPhoneMake} />
            <GlassCircleButton testID="phone-sessions" icon="laptop" accessibilityLabel={t("phoneSessions.title")} size={BUTTON_PX} onPress={() => sessionsSheetOpen.set(true)} />
            <GlassCircleButton testID="phone-search" icon="search" accessibilityLabel={t("phone.search")} size={BUTTON_PX} onPress={() => searchOpen.set("all")} />
            <GlassCircleButton testID="project-new" icon="plus" accessibilityLabel={t("phone.newProject")} size={BUTTON_PX} onPress={() => createProjectOpen.set(true)} />
          </View>
        </View>
      </TopBar>
      <TopBarScroll testID="phone-home-scroll" surface="background" solidFoot foot={PHONE_DOCK_PX + Math.max(PHONE_DOCK_GAP_PX, footRoom())} contentClass="px-3 pt-2 gap-1" contentStyle={{ paddingBottom: PHONE_DOCK_PX + footRoom() + 28 }}>
        <If when={tab() === "chat"}>
          <View testID="phone-tab-view-chat" class="gap-1">
        <HomeRow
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
        <TaskSectionList sections={sections} projectName={projectName} sectionPrefix="phone-tasks" rowPrefix="worker-row" />
            <Each of={groups()} key={(g) => g.name}>
          {(group) => (
            <View>
              <Heading label={group().name} />
              <Each of={group().projects} key={(p) => p.id}>
                {(project) => (
                  <HomeRow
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
                      <Text class="text-[13px] text-muted-foreground">{todosForProject(project().id).length || ""}</Text>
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
        <If when={tab() === "tasks"}>
          <View testID="phone-tab-view-tasks" class="gap-1">
            <If when={sections().length === 0}>
              <View class="items-center justify-center py-16 gap-2">
                <Icon name="list-checks" size={24} tone="muted" />
                <Text class="text-[13px] text-muted-foreground">{t("phone.tasksEmpty")}</Text>
              </View>
            </If>
            <TaskSectionList sections={sections} projectName={projectName} sectionPrefix="phone-tasks-tab" rowPrefix="phone-tasks-row" />
          </View>
        </If>
        <If when={tab() === "make"}>
          <View testID="phone-tab-view-make" class="gap-1">
            <If when={makeItems().length === 0}>
              <View class="items-center justify-center py-16 gap-2">
                <Icon name="file-text" size={24} tone="muted" />
                <Text class="text-[13px] text-muted-foreground">{t("phone.makeEmpty")}</Text>
              </View>
            </If>
            <Each of={makeItems()} key={(a) => a.id}>
              {(artifact) => (
                <ArtifactFileCard testID={`phone-make-row-${artifact().id}`} artifact={artifact()} />
              )}
            </Each>
          </View>
        </If>
      </TopBarScroll>
    </View>
  );
}
