import { signal, Text, View } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { AlertDialog, Button, Input } from "nsh/base";
import type { CairnSchedule } from "../api/types";
import { AUTOMATION_TEMPLATES, type AutomationTemplate } from "../data/automation-templates";
import {
  automationTitle,
  type Cadence,
  cadenceCron,
  DAY_LABELS,
  DEFAULT_CADENCE,
  describeCadence,
  describeSchedule,
  HOUR_STEPS,
  momentLabel,
  nextRun,
  parseCadence,
  WEEK_ORDER,
} from "../lib/automation-cadence";
import { formatRelativeAge } from "../lib/format";
import {
  bootstrapData,
  loadSchedules,
  openNativeMenu,
  removeAutomation,
  runAutomation,
  saveAutomation,
  schedules,
  schedulesError,
  schedulesStatus,
  settingsQuery,
  startCoordinatorDraft,
  toggleAutomation,
} from "../store/app-store";
import { InlineError } from "../ui/feedback";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { MomentField, nextFullHour } from "../ui/moment-field";
import { MacButton, PopUpButton, SegmentedControl, SettingsGroup, SettingsRow, SettingsIconBadge } from "../ui/primitives";
import { CardGrid, FormSheet, gridCellClass, RowMenuButton, SectionHeader, SheetCard, SheetHeading, SheetRow, ToggleSwitch } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";

interface Draft {
  id?: string;
  todoId?: string | null;
  projectId: string | null;
  prompt: string;
  cadence: Cadence;
}

const draft = signal<Draft | null>(null);
const showAllTemplates = signal(false);

function newAutomation(template?: AutomationTemplate) {
  draft.set({
    projectId: null,
    prompt: template ? template.prompt : "",
    cadence: template?.cadence ?? DEFAULT_CADENCE,
  });
}

export function newAutomationMenu(): MenuItem[] {
  return [
    { label: "手动创建", symbol: "pencil", onSelect: () => newAutomation() },
    {
      label: "用 AI 创建",
      symbol: "sparkles",
      onSelect: () => startCoordinatorDraft("帮我创建一个自动化："),
    },
  ];
}

function editAutomation(schedule: CairnSchedule) {
  draft.set({
    id: schedule.id,
    todoId: schedule.todoId,
    projectId: schedule.projectId,
    prompt: schedule.prompt,
    cadence: scheduleCadence(schedule) ?? DEFAULT_CADENCE,
  });
}

function scheduleCadence(schedule: CairnSchedule): Cadence | null {
  if (schedule.kind === "once") return { ...DEFAULT_CADENCE, every: "once", at: schedule.at };
  return schedule.kind === "cron" ? parseCadence(schedule.cron) : null;
}

function lastRunLabel(schedule: CairnSchedule): string {
  if (schedule.pausedReason) return "已自动暂停";
  if (schedule.lastRunError) return "上次失败";
  return schedule.lastRunAt ? `上次 ${formatRelativeAge(schedule.lastRunAt)}` : "还没运行过";
}

function AutomationRow(props: { schedule: CairnSchedule }) {
  const s = () => props.schedule;
  const editable = () => scheduleCadence(s()) !== null;
  const where = () => s().todo?.title ?? s().thread?.projectName ?? "Coordinator";
  const confirmDelete = async () => {
    const answer = await AlertDialog.show({
      title: "删除这个自动化？",
      description: automationTitle(s().prompt) || where(),
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "delete", label: "删除", role: "destructive" },
      ],
    });
    if (answer.action === "delete") await removeAutomation(s().id);
  };
  return (
    <View
      testID={`automation-row-${s().id}`}
      class="min-h-[54px] flex-row items-center gap-3 border-b-[0.5px] border-hairline py-2 last:border-b-0"
    >
      <Button
        disabled={!editable()}
        onPress={() => editAutomation(s())}
        class={`min-w-0 flex-1 flex-row items-center gap-3 ${s().enabled ? "" : "opacity-60"}`}
      >
        <SettingsIconBadge icon="clock" tone="purple" size={22} />
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
            {automationTitle(s().prompt) || where()}
          </Text>
          <Text
            class={`text-[12px] ${s().lastRunError || s().pausedReason ? "text-status-error" : "text-muted-foreground"}`}
            style={{ numberOfLines: 1 }}
          >
            {`${describeSchedule(s())} · ${where()} · ${lastRunLabel(s())}`}
          </Text>
        </View>
      </Button>
      <ToggleSwitch
        testID={`automation-toggle-${s().id}`}
        checked={s().enabled}
        accessibilityLabel={`启用 ${automationTitle(s().prompt) || where()}`}
        onChange={(on) => void toggleAutomation(s().id, on)}
      />
      <RowMenuButton
        testID={`automation-menu-${s().id}`}
        accessibilityLabel="更多操作"
        onPress={() =>
          openNativeMenu([
            { label: "立即运行", symbol: "play", onSelect: () => void runAutomation(s().id) },
            { label: "编辑", symbol: "pencil", disabled: !editable(), onSelect: () => editAutomation(s()) },
            { type: "separator" },
            { label: "删除", symbol: "trash", destructive: true, onSelect: () => void confirmDelete() },
          ])
        }
      />
    </View>
  );
}

function TemplateGrid(props: { templates: readonly AutomationTemplate[] }) {
  return (
    <CardGrid>
      <Each of={props.templates} key={(t) => t.id}>
        {(t, index) => (
          <Button
            testID={`automation-template-${t().id}`}
            onPress={() => newAutomation(t())}
            style={{ width: "50%" }}
            class={`group h-[54px] flex-row items-center gap-3 ${gridCellClass(index(), props.templates.length)}`}
          >
            <View class="h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-brand-linear/[0.14]">
              <Icon name={t().icon} size={15} tone="brand-linear" />
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                {t().title}
              </Text>
              <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {describeCadence(t().cadence)}
              </Text>
            </View>
            <View class="opacity-0 group-hover:opacity-100">
              <Icon name="plus" size={14} tone="muted" />
            </View>
          </Button>
        )}
      </Each>
    </CardGrid>
  );
}

function AutomationSheet() {
  const saving = signal(false);
  const current = () => draft() ?? { projectId: null, prompt: "", cadence: DEFAULT_CADENCE };
  const cadence = () => current().cadence;
  const patch = (next: Partial<Draft>) => draft.set({ ...current(), ...next });
  const patchCadence = (next: Partial<Cadence>) => patch({ cadence: { ...cadence(), ...next } });
  const projects = () => (bootstrapData()?.projects ?? []).filter((p) => !p.archivedAt);
  const projectName = () => projects().find((p) => p.id === current().projectId)?.name ?? "Coordinator";
  const toggleDay = (day: number) => {
    const days = cadence().days.includes(day) ? cadence().days.filter((d) => d !== day) : [...cadence().days, day];
    if (days.length > 0) patchCadence({ days });
  };
  const submit = async () => {
    saving.set(true);
    const saved = await saveAutomation({
      id: current().id,
      todoId: current().todoId,
      projectId: current().projectId,
      prompt: current().prompt,
      ...(cadence().every === "once" ? { at: cadence().at ?? undefined } : { cron: cadenceCron(cadence()) }),
    });
    saving.set(false);
    if (saved) draft.set(null);
  };
  const stepItems = () =>
    HOUR_STEPS.map((hours) => ({
      label: hours === 1 ? "1 小时" : `${hours} 小时`,
      checked: hours === cadence().hours,
      onSelect: () => patchCadence({ hours }),
    }));
  const chooseEvery = (every: string) => {
    if (every === "once") patchCadence({ every: "once", at: cadence().at ?? nextFullHour() });
    if (every === "hours") patchCadence({ every: "hours", minute: 0 });
    if (every === "time") patchCadence({ every: "time" });
  };
  const upcoming = () => nextRun(cadence());

  return (
    <FormSheet
      testID="automation-sheet"
      open={draft() !== null}
      icon={<SettingsIconBadge icon="clock" tone="purple" size={24} />}
      title={current().id ? "编辑自动化" : "新建自动化"}
      confirm={saving() ? "保存中…" : current().id ? "保存" : "创建"}
      busy={saving()}
      disabled={current().prompt.trim().length === 0 || upcoming() === null}
      footer={
        <View class="flex-row items-center gap-1.5">
          <Icon name="clock" size={13} tone="muted" />
          <Text testID="automation-next" class="text-[12px] text-muted-foreground">
            {upcoming() === null ? "选一个以后的时间" : `下次运行 ${momentLabel(upcoming()!)}`}
          </Text>
        </View>
      }
      onConfirm={() => void submit()}
      onClose={() => draft.set(null)}
    >
      <SheetCard>
        <SheetRow label="在哪里运行">
          <PopUpButton
            testID="automation-project"
            accessibilityLabel="在哪里运行"
            look="plain"
            icon={<Icon name={current().projectId === null ? "message" : "folder"} size={14} tone="fg" />}
            value={projectName()}
            disabled={Boolean(current().todoId)}
            items={() => [
              { label: "Coordinator", checked: current().projectId === null, onSelect: () => patch({ projectId: null }) },
              ...projects().map((p) => ({
                label: p.name,
                checked: p.id === current().projectId,
                onSelect: () => patch({ projectId: p.id }),
              })),
            ]}
          />
        </SheetRow>
      </SheetCard>
      <SheetHeading label="要做什么" />
      <Input
        testID="automation-prompt"
        multiline
        autoFocus
        value={current().prompt}
        onChange={(e) => patch({ prompt: e.value })}
        placeholder="到时间后要做什么？"
        style={{ borderCurve: "continuous" }}
        class="min-h-[88px] max-h-[200px] rounded-[12px] border border-foreground/[0.16] bg-field px-3 py-2.5 text-[13px] leading-[19px] text-foreground focus:border-foreground/40"
      />
      <SheetHeading label="什么时候">
        <SegmentedControl
          testIDPrefix="automation-every"
          value={cadence().every}
          options={[
            { id: "once", label: "一次" },
            { id: "hours", label: "每隔几小时" },
            { id: "time", label: "每天" },
          ]}
          onChange={chooseEvery}
        />
      </SheetHeading>
      <SheetCard>
        <View class="h-[52px] flex-row items-center gap-3">
          <If when={cadence().every === "once"}>
            <Text class="flex-1 text-[13px] text-foreground">日期和时间</Text>
            <MomentField testID="automation-at" value={cadence().at ?? nextFullHour()} withDate onChange={(at) => patchCadence({ at })} />
          </If>
          <If when={cadence().every !== "once"}>
            <Text class="text-[13px] text-foreground">星期</Text>
            <View class="flex-1 flex-row items-center gap-1">
              <Each of={[...WEEK_ORDER]} key={(d) => d}>
                {(day) => (
                  <Button
                    testID={`automation-day-${day()}`}
                    accessibilityLabel={`星期${DAY_LABELS[day()]}`}
                    selected={cadence().days.includes(day())}
                    onPress={() => toggleDay(day())}
                    style={{ borderCurve: "continuous" }}
                    class={`h-[30px] w-[30px] items-center justify-center rounded-[9px] ${cadence().days.includes(day()) ? FILL.selected : FILL.idle}`}
                  >
                    <Text class={`text-[12px] ${cadence().days.includes(day()) ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                      {DAY_LABELS[day()]}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
            <If when={cadence().every === "hours"}>
              <Text class="text-[12px] text-muted-foreground">每隔</Text>
              <PopUpButton
                testID="automation-step"
                accessibilityLabel="选择间隔"
                look="field"
                icon={<Icon name="hourglass" size={14} tone="fg" />}
                value={`${cadence().hours} 小时`}
                items={stepItems}
              />
            </If>
            <If when={cadence().every === "time"}>
              <Text class="text-[12px] text-muted-foreground">时间</Text>
              <MomentField
                testID="automation-time"
                value={new Date(2026, 0, 5, cadence().hour, cadence().minute).getTime()}
                onChange={(at) => patchCadence({ hour: new Date(at).getHours(), minute: new Date(at).getMinutes() })}
              />
            </If>
          </If>
        </View>
      </SheetCard>
      <Text testID="automation-summary" class="px-3.5 pt-2.5 text-[12px] text-muted-foreground">
        {`${describeCadence(cadence())}，在 ${projectName()} 运行`}
      </Text>
    </FormSheet>
  );
}

export function AutomationsSection() {
  const matches = (text: string) => text.toLowerCase().includes(settingsQuery().trim().toLowerCase());
  const mine = () => schedules().filter((s) => matches(`${s.prompt} ${s.todo?.title ?? ""} ${s.thread?.projectName ?? ""}`));
  const templates = () => AUTOMATION_TEMPLATES.filter((t) => matches(`${t.title} ${t.prompt}`));
  const expanded = () => showAllTemplates() || settingsQuery().trim().length > 0;
  const groups = () =>
    (["代码", "工作", "这台电脑"] as const)
      .map((group) => ({ group, items: templates().filter((t) => t.group === group) }))
      .filter((g) => g.items.length > 0);
  return (
    <View testID="settings-automations-section" class="gap-5">
      <If when={schedulesStatus() === "loading"}>
        <SkeletonRows label="正在读取自动化" />
      </If>
      <If when={schedulesStatus() === "error"}>
        <InlineError
          testID="automations-load-error"
          message="读取失败"
          detail={schedulesError()}
          onRetry={() => void loadSchedules()}
        />
      </If>
      <If when={mine().length > 0}>
        <View>
          <SectionHeader title="我的自动化" />
          <SettingsGroup>
            <Each of={mine()} key={(s) => s.id}>
              {(s) => <AutomationRow schedule={s()} />}
            </Each>
          </SettingsGroup>
        </View>
      </If>
      <If when={!expanded()}>
        <View>
          <SectionHeader
            title="推荐"
            action={{
              label: `查看全部 ${AUTOMATION_TEMPLATES.length} 个`,
              testID: "automation-see-all",
              onPress: () => showAllTemplates.set(true),
            }}
          />
          <TemplateGrid templates={AUTOMATION_TEMPLATES.slice(0, 6)} />
        </View>
      </If>
      <If when={expanded()}>
        <Each of={groups()} key={(g) => g.group}>
          {(g) => (
            <View>
              <SectionHeader title={g().group} />
              <TemplateGrid templates={g().items} />
            </View>
          )}
        </Each>
        <If when={groups().length === 0 && mine().length === 0}>
          <Text class="py-10 text-center text-[13px] text-muted-foreground">没有匹配的自动化</Text>
        </If>
      </If>
      <AutomationSheet />
    </View>
  );
}
