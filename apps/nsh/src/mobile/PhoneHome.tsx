import { colorScheme, keyboardFrame, Text, View } from "nsh";
import { Button } from "nsh/base";
import { focusComposer } from "../components/ConversationComposer";
import { t } from "../i18n";
import { footRoom } from "../lib/phone";
import { projectColorValue } from "../lib/project-colors";
import { groupedProjects, selectView, todosForProject } from "../store/app-store";
import { GlassFill } from "../ui/glass-fill";
import { CairnMark, Icon, projectIconName } from "../ui/icons";
import { SURFACE_PRESETS, surfaceShellClass } from "../ui/surface-tokens";
import { PhoneListRow, PhoneSectionHeading, PhoneTasks } from "./PhoneTasks";

const ASK_PX = 52;
const ASK_GAP_PX = 12;

export function PhoneHome() {
  const groups = () => groupedProjects().filter((group) => group.projects.length > 0);
  const askCoordinator = () => {
    selectView({ kind: "coordinator" });
    setTimeout(focusComposer, 400);
  };

  return (
    <View testID="phone-home" class="flex-1 bg-background">
      <PhoneTasks
        bottomInset={ASK_PX + Math.max(ASK_GAP_PX, footRoom())}
        footer={
          <View class="gap-1 pt-2">
            <PhoneListRow
              testID="nav-coordinator"
              icon={<CairnMark size={22} tone="fg" />}
              title="Coordinator"
              detail={t("phone.coordinatorDetail")}
              onPress={() => selectView({ kind: "coordinator" })}
            />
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
        }
      />
      <If when={keyboardFrame().height === 0}>
        <Button
          testID="phone-ask"
          accessibilityLabel={t("phone.askCoordinator")}
          onPress={askCoordinator}
          style={{
            ...SURFACE_PRESETS.capsule,
            position: "absolute",
            left: 16,
            right: 16,
            bottom: Math.max(ASK_GAP_PX, footRoom()),
            height: ASK_PX,
          }}
          class={`group flex-row items-center px-5 ${surfaceShellClass("capsule")}`}
        >
          <GlassFill corner={999} pressable />
          <Text class="text-[15px] text-muted-foreground">{t("phone.askCoordinatorPlaceholder")}</Text>
        </Button>
      </If>
    </View>
  );
}
