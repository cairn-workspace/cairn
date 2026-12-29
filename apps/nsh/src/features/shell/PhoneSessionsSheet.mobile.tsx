import { colorScheme, type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { CairnMachine, CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { deviceName, machineActivity } from "../../lib/format";
import { machineOfflineCheckHint } from "../../lib/machine-offline";
import { normalizeGithubRepoInput } from "../../lib/git-settings";
import { sortTodosByRecencyDesc } from "../../lib/recency-order";
import { withLatinSpaces } from "../../lib/task-standing";
import {
  activeTodos,
  bootstrapData,
  createNewProjectResult,
  refreshBootstrapQuiet,
  selectView,
  sessionsSheetOpen,
  updateProjectGitSettings,
} from "../../store/app-store";
import { executionEngineKey } from "../../lib/brand-identity";
import { EngineMark, hasEngineMark, Icon, MachineMark, SourceMark } from "../../ui/icons";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { Spinner } from "../../ui/loading";
import { PhoneSheet } from "../../ui/phone-sheet";
import { StatusDot } from "../../ui/primitives";
import { openTask } from "../../ui/task-menu";

type SheetMode = "list" | "folder" | "repo";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ACTIVE_PHASES = new Set(["running", "queued", "waiting", "waiting_merge"]);

function formatShortDate(ms?: string | number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

function folderBasename(raw: string): string {
  const cleaned = raw.trim().replace(/[\\/]+$/, "");
  return cleaned.split(/[\\/]/).filter(Boolean).at(-1) ?? cleaned;
}

function repoBasename(raw: string): string {
  return raw.split("/").filter(Boolean).at(-1) ?? raw;
}

function HeaderCircleButton(props: {
  testID: string;
  label: string;
  dark: boolean;
  disabled?: boolean;
  onPress: () => void;
  children: JSX.Element;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-11 w-11 items-center justify-center rounded-full ${props.dark ? "bg-[#2C2C2E] active:bg-[#3A3A3C]" : "bg-foreground/[0.08] active:bg-foreground/[0.14]"}`}
    >
      {props.children}
    </Button>
  );
}

function ActionRow(props: { testID: string; label: string; dark: boolean; onPress: () => void }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`min-h-[52px] flex-row items-center gap-3 rounded-[16px] px-4 py-3 ${props.dark ? "bg-[#1C1C1E] active:bg-[#2C2C2E]" : "bg-foreground/[0.05] active:bg-foreground/[0.1]"}`}
    >
      <View class="h-7 w-7 shrink-0 items-center justify-center rounded-full bg-foreground/[0.1]">
        <Icon name="plus" size={16} tone="fg" />
      </View>
      <Text class="min-w-0 flex-1 text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
      <Icon name="chevron-right" size={16} tone="muted" />
    </View>
  );
}

function SessionRow(props: {
  testID: string;
  icon: JSX.Element;
  title: string;
  subtitle?: string;
  divider: boolean;
  onPress: () => void;
}) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.title}
      onPress={props.onPress}
      class={`min-h-[56px] flex-row items-center gap-3 px-4 py-3 active:bg-foreground/[0.08] ${props.divider ? "border-t-[0.5px] border-hairline" : ""}`}
    >
      <View class="h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-foreground/[0.07]">
        {props.icon}
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {props.title}
        </Text>
        <If when={Boolean(props.subtitle)}>
          <Text
            class="text-[13px] text-muted-foreground"
            style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
          >
            {props.subtitle}
          </Text>
        </If>
      </View>
      <Icon name="chevron-right" size={16} tone="muted" />
    </View>
  );
}

function SectionHeading(props: { label: string }) {
  return (
    <Text class="px-1 pt-1 text-[12px] font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>
      {props.label}
    </Text>
  );
}

export function PhoneSessionsSheet() {
  const mode = signal<SheetMode>("list");
  const refreshing = signal(false);
  const saving = signal(false);
  const error = signal<string | null>(null);
  const pickedMachineId = signal<string>("");
  const folderPath = signal("");
  const folderName = signal("");
  const repoInput = signal("");
  const repoBranch = signal("main");

  const dark = () => colorScheme() === "dark";
  const cardClass = () =>
    dark() ? "rounded-[16px] bg-[#1C1C1E] overflow-hidden" : "rounded-[16px] bg-foreground/[0.05] overflow-hidden";
  const inputClass = () =>
    `min-h-[44px] rounded-[12px] px-3 text-[15px] text-foreground ${dark() ? "bg-[#2C2C2E]" : "bg-foreground/[0.07]"}`;

  const machines = () => (bootstrapData()?.machines ?? []).filter((m) => m.kind !== "simulator");
  const onlineMachines = () => machines().filter((m) => m.online);
  const projectById = (id?: string | null) => bootstrapData()?.projects.find((p) => p.id === id);
  const machineById = (id?: string | null) => machines().find((m) => m.id === id);

  const activeSessions = () =>
    sortTodosByRecencyDesc(
      activeTodos().filter((todo) => todo.phase === "running" || todo.phase === "queued"),
    ).slice(0, 6);

  const recentSessions = () => {
    const activeIds = new Set(activeSessions().map((todo) => todo.id));
    return sortTodosByRecencyDesc(
      activeTodos().filter((todo) => !activeIds.has(todo.id) && (Boolean(todo.projectId) || Boolean(todo.oarSessionId))),
    ).slice(0, 12);
  };

  const sessionSubtitle = (todo: CairnTodo) => {
    const date = formatShortDate(todo.lastRunAt);
    const project = projectById(todo.projectId);
    const branch = project?.baseBranch?.trim() || "";
    const machine = machineById(todo.execution?.machineId);
    const second = branch || project?.name || (machine ? deviceName(machine) : "");
    return [date, second].filter(Boolean).join(" · ");
  };

  const resetForms = () => {
    mode.set("list");
    saving.set(false);
    error.set(null);
    folderPath.set("");
    folderName.set("");
    repoInput.set("");
    repoBranch.set("main");
  };

  const close = () => {
    resetForms();
    sessionsSheetOpen.set(false);
  };

  const refresh = async () => {
    if (refreshing()) return;
    error.set(null);
    refreshing.set(true);
    try {
      await refreshBootstrapQuiet();
    } catch {
      error.set(t("phoneSessions.refreshFailed"));
    } finally {
      refreshing.set(false);
    }
  };

  const openFolderForm = (machineId?: string) => {
    error.set(null);
    pickedMachineId.set(machineId || onlineMachines()[0]?.id || machines()[0]?.id || "");
    mode.set("folder");
  };

  const openSession = (todo: CairnTodo) => {
    close();
    openTask(todo);
  };

  const submitFolder = async () => {
    const cleanPath = folderPath().trim();
    const machineId = pickedMachineId() || onlineMachines()[0]?.id || machines()[0]?.id || "";
    if (!cleanPath || saving()) return;
    error.set(null);
    saving.set(true);
    try {
      const result = await createNewProjectResult({
        name: folderName().trim() || folderBasename(cleanPath),
        repoKind: "local",
        localPath: cleanPath,
        ...(machineId ? { localMachineId: machineId } : {}),
      });
      if (!result.ok) {
        error.set(result.error);
        return;
      }
      close();
      selectView({ kind: "project", projectId: result.id });
    } finally {
      saving.set(false);
    }
  };

  const submitRepo = async () => {
    const normalized = normalizeGithubRepoInput(repoInput());
    if (!normalized || saving()) return;
    error.set(null);
    saving.set(true);
    try {
      const branch = repoBranch().trim();
      const result = await createNewProjectResult({
        name: repoBasename(normalized),
        repoKind: "github",
        githubRepo: normalized,
      });
      if (!result.ok) {
        error.set(result.error);
        return;
      }
      if (branch && branch !== "main") {
        await updateProjectGitSettings(result.id, { baseBranch: branch });
      }
      close();
      selectView({ kind: "project", projectId: result.id });
    } finally {
      saving.set(false);
    }
  };

  const machineSubtitle = (machine: CairnMachine) => {
    const count = machine.running?.length ?? 0;
    if (count > 0) return t("phoneSessions.runningCount", { count });
    if (machine.online) return t("phoneSessions.machineOnline");
    const status = machineActivity(machine);
    const hint = machineOfflineCheckHint(machine.offlineReason);
    return hint ? `${status} · ${hint}` : status;
  };

  const header = (
    <View class="h-[52px] flex-row items-center justify-between px-4 pb-2">
      <If when={mode() === "list"}>
        <HeaderCircleButton testID="phone-sessions-close" label={t("phoneSessions.close")} dark={dark()} onPress={close}>
          <Icon name="close" size={18} tone="fg" />
        </HeaderCircleButton>
      </If>
      <If when={mode() !== "list"}>
        <HeaderCircleButton testID="phone-sessions-back" label={t("phoneSessions.back")} dark={dark()} onPress={() => { error.set(null); mode.set("list"); }}>
          <Icon name="chevron-left" size={18} tone="fg" />
        </HeaderCircleButton>
      </If>
      <Text testID="phone-sessions-title" class="text-[17px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
        {t("phoneSessions.title")}
      </Text>
      <HeaderCircleButton testID="phone-sessions-refresh" label={t("phoneSessions.refresh")} dark={dark()} disabled={refreshing()} onPress={() => void refresh()}>
        <If when={refreshing()}>
          <Spinner size={16} />
        </If>
        <If when={!refreshing()}>
          <Icon name="refresh-cw" size={16} tone="fg" />
        </If>
      </HeaderCircleButton>
    </View>
  );

  return (
    <PhoneSheet testID="phone-sessions-sheet" label={t("phoneSessions.title")} open={sessionsSheetOpen()} fullHeight surfaceClass={dark() ? "bg-[#000000]" : "bg-popover"} header={header} onClose={close}>
      <View class="gap-3 px-4 pt-2 pb-6">
        <If when={error()}>
          {(message) => (
            <View testID="phone-sessions-error" role="alert" class="flex-row items-center gap-2 rounded-[14px] bg-status-error/15 px-3.5 py-2.5">
              <Text class="min-w-0 flex-1 text-[13px] leading-[18px] text-status-error">{message()}</Text>
              <Button
                testID="phone-sessions-error-dismiss"
                accessibilityLabel={t("phoneSessions.dismissError")}
                onPress={() => error.set(null)}
                class="h-11 w-11 shrink-0 items-center justify-center rounded-full"
              >
                <Icon name="close" size={16} tone="muted" />
              </Button>
            </View>
          )}
        </If>
        <If when={mode() === "list"}>
          <ActionRow testID="phone-sessions-new-folder" label={t("phoneSessions.newFolder")} dark={dark()} onPress={() => openFolderForm()} />
          <If when={activeSessions().length > 0}>
            <View class="gap-1.5">
              <SectionHeading label={t("phoneSessions.activeHeading")} />
              <View class={cardClass()}>
                <Each of={activeSessions()} key={(todo) => todo.id}>
                  {(todo, idx) => (
                    <SessionRow
                      testID={`phone-session-active-${todo().id}`}
                      icon={hasEngineMark(executionEngineKey(todo().execution)) ? <EngineMark runtime={executionEngineKey(todo().execution)} size={18} /> : <MachineMark machine={machineById(todo().execution?.machineId)} size={18} />}
                      title={withLatinSpaces(todo().title)}
                      subtitle={withLatinSpaces(sessionSubtitle(todo()))}
                      divider={idx() > 0}
                      onPress={() => openSession(todo())}
                    />
                  )}
                </Each>
              </View>
            </View>
          </If>
          <ActionRow testID="phone-sessions-add-repo" label={t("phoneSessions.addRepo")} dark={dark()} onPress={() => { error.set(null); mode.set("repo"); }} />
          <If when={recentSessions().length > 0}>
            <View class="gap-1.5">
              <SectionHeading label={t("phoneSessions.recentHeading")} />
              <View class={cardClass()}>
                <Each of={recentSessions()} key={(todo) => todo.id}>
                  {(todo, idx) => (
                    <SessionRow
                      testID={`phone-session-recent-${todo().id}`}
                      icon={hasEngineMark(executionEngineKey(todo().execution)) ? <EngineMark runtime={executionEngineKey(todo().execution)} size={18} /> : todo().execution?.provider ? <SourceMark provider={todo().execution?.provider} size={18} /> : <MachineMark machine={machineById(todo().execution?.machineId)} size={18} />}
                      title={withLatinSpaces(todo().title)}
                      subtitle={withLatinSpaces(sessionSubtitle(todo()))}
                      divider={idx() > 0}
                      onPress={() => openSession(todo())}
                    />
                  )}
                </Each>
              </View>
            </View>
          </If>
          <If when={machines().length > 0}>
            <View class="gap-1.5">
              <SectionHeading label={t("phoneSessions.linkedHeading")} />
              <View class={cardClass()}>
                <Each of={machines()} key={(m) => m.id}>
                  {(machine, idx) => (
                    <SessionRow
                      testID={`phone-session-machine-${machine().id}`}
                      icon={
                        <View testID={`phone-session-machine-mark-${machine().id}`} class="relative items-center justify-center">
                          <MachineMark machine={machine()} size={20} />
                          <View style={{ position: "absolute", right: -3, bottom: -2 }}>
                            <StatusDot tone={machine().online ? "running" : "neutral"} size={7} />
                          </View>
                        </View>
                      }
                      title={deviceName(machine())}
                      subtitle={machineSubtitle(machine())}
                      divider={idx() > 0}
                      onPress={() => openFolderForm(machine().id)}
                    />
                  )}
                </Each>
              </View>
            </View>
          </If>
        </If>

        <If when={mode() === "folder"}>
          <View class={`gap-3 p-4 ${cardClass()}`}>
            <Text class="text-[16px] font-semibold text-foreground">{t("phoneSessions.folderHeading")}</Text>
            <If when={onlineMachines().length > 0}>
              <View class="flex-row flex-wrap gap-2">
                <Each of={onlineMachines()} key={(m) => m.id}>
                  {(machine) => {
                    const selected = () => (pickedMachineId() || onlineMachines()[0]?.id) === machine().id;
                    return (
                      <Button testID={`phone-sessions-machine-${machine().id}`} onPress={() => pickedMachineId.set(machine().id)} class={`min-h-[44px] flex-row items-center gap-2 rounded-full px-3.5 ${selected() ? "bg-primary" : dark() ? "bg-[#2C2C2E] active:bg-[#3A3A3C]" : "bg-foreground/[0.08]"}`}>
                        <MachineMark machine={machine()} size={16} />
                        <StatusDot tone="running" size={6} />
                        <Text class={`text-[14px] font-medium ${selected() ? "text-primary-foreground" : "text-foreground"}`}>{deviceName(machine())}</Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
            <View class="gap-1.5">
              <Text class="text-[13px] text-muted-foreground">{t("phoneSessions.folderPathLabel")}</Text>
              <Input testID="phone-sessions-folder-path" {...LITERAL_TEXT} value={folderPath()} onChange={(e) => folderPath.set(e.value)} onSubmit={() => void submitFolder()} placeholder={t("phoneSessions.folderPathPlaceholder")} class={inputClass()} />
            </View>
            <View class="gap-1.5">
              <Text class="text-[13px] text-muted-foreground">{t("phoneSessions.folderNameLabel")}</Text>
              <Input testID="phone-sessions-folder-name" value={folderName()} onChange={(e) => folderName.set(e.value)} onSubmit={() => void submitFolder()} placeholder={t("phoneSessions.folderNamePlaceholder")} class={inputClass()} />
            </View>
            <Button testID="phone-sessions-folder-submit" disabled={!folderPath().trim() || saving()} onPress={() => void submitFolder()} class="min-h-[48px] items-center justify-center rounded-[14px] bg-primary px-4 disabled:opacity-40">
              <Text class="text-[15px] font-semibold text-primary-foreground">{saving() ? t("phoneSessions.starting") : t("phoneSessions.startFolder")}</Text>
            </Button>
          </View>
        </If>

        <If when={mode() === "repo"}>
          <View class={`gap-3 p-4 ${cardClass()}`}>
            <Text class="text-[16px] font-semibold text-foreground">{t("phoneSessions.repoHeading")}</Text>
            <View class="gap-1.5">
              <Text class="text-[13px] text-muted-foreground">{t("phoneSessions.repoInputLabel")}</Text>
              <Input testID="phone-sessions-repo-input" {...LITERAL_TEXT} value={repoInput()} onChange={(e) => repoInput.set(e.value)} onSubmit={() => void submitRepo()} placeholder={t("phoneSessions.repoInputPlaceholder")} class={inputClass()} />
            </View>
            <View class="gap-1.5">
              <Text class="text-[13px] text-muted-foreground">{t("phoneSessions.repoBranchLabel")}</Text>
              <Input testID="phone-sessions-repo-branch" {...LITERAL_TEXT} value={repoBranch()} onChange={(e) => repoBranch.set(e.value)} onSubmit={() => void submitRepo()} placeholder={t("phoneSessions.repoBranchPlaceholder")} class={inputClass()} />
            </View>
            <Button testID="phone-sessions-repo-submit" disabled={!normalizeGithubRepoInput(repoInput()) || saving()} onPress={() => void submitRepo()} class="min-h-[48px] items-center justify-center rounded-[14px] bg-primary px-4 disabled:opacity-40">
              <Text class="text-[15px] font-semibold text-primary-foreground">{saving() ? t("phoneSessions.binding") : t("phoneSessions.bindRepo")}</Text>
            </Button>
          </View>
        </If>
      </View>
    </PhoneSheet>
  );
}
