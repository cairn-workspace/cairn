import { colorScheme, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { focusComposer } from "../components/ConversationComposer";
import { DiskCard } from "../components/DiskCard";
import { signOf } from "../components/TaskGroup";
import { UpdatedNotice } from "../components/UpdatedNotice";
import { t } from "../i18n";
import { footRoom } from "../lib/phone";
import { rowDetail, taskTone, withLatinSpaces } from "../lib/task-standing";
import { bootstrapData, openSettings, searchOpen, selectView, tasksBySection } from "../store/app-store";
import { AccountFace } from "../ui/account-face";
import { EngineMark, hasEngineMark, Icon } from "../ui/icons";
import { TaskSkeletonRows } from "../ui/loading";
import { StatusDot } from "../ui/primitives";
import { StateSign } from "../ui/state-sign";
import { openTask, openTaskMenu } from "../ui/task-menu";
import { TopBar, TopBarScroll } from "../ui/top-bar";

const TASK_SECTIONS = new Set(["failed", "needs_input", "working", "up_next", "resolved"]);
const BUTTON_PX = 44;
const ASK_PX = 52;
const ASK_GAP_PX = 12;

export function PhoneListRow(props: {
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
      class="min-h-[56px] flex-row items-center gap-3 rounded-[14px] px-3 py-2 active:bg-foreground/[0.06]"
    >
      <View class="w-7 shrink-0 items-center">{props.icon}</View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {props.title}
        </Text>
        <If when={props.detail}>
          <Text class="text-[12px] text-muted-foreground tabular-nums" style={{ numberOfLines: 1 }}>
            {props.detail}
          </Text>
        </If>
      </View>
      {props.trailing}
    </View>
  );
}

export function PhoneSectionHeading(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="h-9 flex-row items-end justify-between px-2 pb-1">
      <Text class="text-[13px] font-medium text-muted-foreground">{props.label}</Text>
      {props.children}
    </View>
  );
}

export function PhoneTasks(props: { footer?: JSX.Element; bottomInset?: number }) {
  const dark = () => colorScheme() === "dark";
  const user = () => bootstrapData()?.user;
  const userName = () => user()?.displayName ?? user()?.name ?? user()?.email ?? "Cairn";
  const projectName = (id?: string | null) => bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "";
  const sections = () => tasksBySection().filter((section) => TASK_SECTIONS.has(section.id));
  const startNewTask = () => {
    selectView({ kind: "coordinator" });
    setTimeout(focusComposer, 400);
  };
  const foot = () => props.bottomInset ?? ASK_PX + Math.max(ASK_GAP_PX, footRoom());

  return (
    <View
      testID="phone-tasks"
      class="flex-1 bg-background"
      style={dark() ? { backgroundColor: "#000000" } : undefined}
    >
      <TopBar>
        <View class="flex-1 flex-row items-center justify-between px-1">
          <Button
            testID="open-settings-btn"
            accessibilityLabel={t("phone.settings")}
            onPress={() => openSettings()}
            class="items-center justify-center rounded-full"
            style={{
              width: BUTTON_PX,
              height: BUTTON_PX,
              backgroundColor: dark() ? "#1C1C1E" : undefined,
              borderWidth: dark() ? 0.5 : 0,
              borderColor: dark() ? "rgba(255,255,255,0.10)" : undefined,
            }}
          >
            <AccountFace name={userName()} picture={user()?.avatarUrl} size={34} />
          </Button>
          <View class="min-w-0 flex-1 items-center px-2">
            <Text testID="phone-tasks-title" class="text-[17px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {t("phoneTasks.title")}
            </Text>
          </View>
          <View
            testID="phone-tasks-actions"
            class="flex-row items-center rounded-full"
            style={{
              height: BUTTON_PX,
              backgroundColor: dark() ? "#202020" : "rgba(0,0,0,0.06)",
              borderWidth: 0.5,
              borderColor: dark() ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)",
            }}
          >
            <Button
              testID="phone-search"
              accessibilityLabel={t("phoneTasks.sessions")}
              onPress={() => searchOpen.set("all")}
              class="items-center justify-center rounded-l-full active:bg-foreground/[0.08]"
              style={{ width: BUTTON_PX, height: BUTTON_PX }}
            >
              <Icon name="search" size={18} />
            </Button>
            <View style={{ width: 0.5, height: 20, backgroundColor: dark() ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.10)" }} />
            <Button
              testID="phone-tasks-new"
              accessibilityLabel={t("phoneTasks.newTask")}
              onPress={startNewTask}
              class="items-center justify-center rounded-r-full active:bg-foreground/[0.08]"
              style={{ width: BUTTON_PX, height: BUTTON_PX }}
            >
              <Icon name="plus" size={19} />
            </Button>
          </View>
        </View>
      </TopBar>
      <TopBarScroll
        testID="phone-home-scroll"
        surface="background"
        solidFoot
        foot={foot()}
        contentClass="px-3 pt-2 gap-2"
        contentStyle={{ paddingBottom: foot() + 28 }}
      >
        <UpdatedNotice />
        <DiskCard />
        <If when={!bootstrapData() || sections().length === 0}>
          <View class="gap-2">
            <TaskSkeletonRows count={5} label={t("phoneTasks.loading")} />
            <If when={Boolean(bootstrapData()) && sections().length === 0}>
              <Text testID="phone-tasks-empty" class="px-3 text-center text-[13px] text-muted-foreground">
                {t("phoneTasks.empty")}
              </Text>
            </If>
          </View>
        </If>
        <Each of={sections()} key={(s) => s.id}>
          {(section) => (
            <View testID={`phone-tasks-${section().id}`} class="gap-1">
              <PhoneSectionHeading label={section().label} />
              <View
                class="overflow-hidden rounded-[16px]"
                style={dark() ? { backgroundColor: "#1C1C1E", borderWidth: 0.5, borderColor: "rgba(255,255,255,0.08)" } : undefined}
              >
                <Each of={section().items} key={(item) => item.id}>
                  {(task, index) => (
                    <View style={index() > 0 ? { borderTopWidth: 0.5, borderTopColor: dark() ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)" } : undefined}>
                      <PhoneListRow
                        testID={`worker-row-${task().id}`}
                        icon={hasEngineMark(task().execution?.runtime) ? <EngineMark runtime={task().execution?.runtime} size={20} /> : <StatusDot tone={taskTone(task())} size={8} />}
                        title={withLatinSpaces(task().title)}
                        detail={withLatinSpaces(rowDetail(task(), projectName(task().projectId)))}
                        trailing={<StateSign state={signOf(task()).state} tone={signOf(task()).tone} />}
                        onPress={() => openTask(task())}
                        onHold={() => openTaskMenu(task())}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          )}
        </Each>
        {props.footer}
      </TopBarScroll>
    </View>
  );
}
