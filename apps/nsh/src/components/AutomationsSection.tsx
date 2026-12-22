import { signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import type { CairnSchedule } from "../api/types";
import { AUTOMATION_TEMPLATES, type AutomationTemplate } from "../data/automation-templates";
import {
  automationTitle,
  type Cadence,
  cadenceCron,
  clockLabel,
  DAY_LABELS,
  DEFAULT_CADENCE,
  describeCadence,
  describeSchedule,
  EVERY_DAY,
  HOUR_STEPS,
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
  toggleAutomation,
} from "../store/app-store";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { MacButton, SettingsGroup, SettingsRow, SettingsIconBadge } from "../ui/primitives";
import { CardGrid, FormSheet, gridCellClass, RowMenuButton, SectionHeader, SHEET_CONTROL, SheetCard, SheetRow, ToggleSwitch } from "../ui/settings-parts";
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

export function newAutomation(template?: AutomationTemplate) {
  draft.set({
    projectId: null,
    prompt: template ? template.prompt : "",
    cadence: template?.cadence ?? DEFAULT_CADENCE,
  });
}

function editAutomation(schedule: CairnSchedule) {
  draft.set({
    id: schedule.id,
    todoId: schedule.todoId,
    projectId: schedule.projectId,
    prompt: schedule.prompt,
    cadence: parseCadence(schedule.cron) ?? DEFAULT_CADENCE,
  });
}

function lastRunLabel(schedule: CairnSchedule): string {
  if (schedule.pausedReason) return "已自动暂停";
  if (schedule.lastRunError) return "上次失败";
  return schedule.lastRunAt ? `上次 ${formatRelativeAge(schedule.lastRunAt)}` : "还没运行过";
}

function AutomationRow(props: { schedule: CairnSchedule }) {
  const s = () => props.schedule;
  const editable = () => s().kind === "cron" && parseCadence(s().cron) !== null;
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
      cron: cadenceCron(cadence()),
    });
    saving.set(false);
    if (saved) draft.set(null);
  };
  const pickHour = () =>
    openNativeMenu(
      Array.from({ length: 24 }, (_, hour) => ({
        label: clockLabel(hour, cadence().minute),
        checked: hour === cadence().hour,
        onSelect: () => patchCadence({ hour }),
      })),
    );
  const pickMinute = () =>
    openNativeMenu(
      [0, 10, 15, 20, 30, 40, 45, 50].map((minute) => ({
        label: `${String(minute).padStart(2, "0")} 分`,
        checked: minute === cadence().minute,
        onSelect: () => patchCadence({ minute }),
      })),
    );
  const pickStep = () =>
    openNativeMenu(
      HOUR_STEPS.map((hours) => ({
        label: hours === 1 ? "每小时" : `每 ${hours} 小时`,
        checked: hours === cadence().hours,
        onSelect: () => patchCadence({ hours }),
      })),
    );

  return (
    <FormSheet
      testID="automation-sheet"
      open={draft() !== null}
      icon={<SettingsIconBadge icon="clock" tone="purple" size={24} />}
      title={current().id ? "编辑自动化" : "新建自动化"}
      confirm={saving() ? "保存中…" : current().id ? "保存" : "创建"}
      busy={saving()}
      disabled={current().prompt.trim().length === 0}
      onConfirm={() => void submit()}
      onClose={() => draft.set(null)}
    >
      <View class="gap-3">
        <View class="rounded-[14px] bg-card p-3" style={{ borderCurve: "continuous" }}>
          <Input
            testID="automation-prompt"
            multiline
            autoFocus
            value={current().prompt}
            onChange={(e) => patch({ prompt: e.value })}
            placeholder="到时间后要做什么？"
            class="min-h-[96px] max-h-[200px] text-[13px] leading-[19px] text-foreground"
          />
        </View>
        <SheetCard>
          <SheetRow label="在哪里运行" hint="结果会发到这个对话">
            <Button
              testID="automation-project"
              onPress={() =>
                openNativeMenu([
                  { label: "Coordinator", checked: current().projectId === null, onSelect: () => patch({ projectId: null }) },
                  ...projects().map((p) => ({
                    label: p.name,
                    checked: p.id === current().projectId,
                    onSelect: () => patch({ projectId: p.id }),
                  })),
                ])
              }
              disabled={Boolean(current().todoId)}
              class={SHEET_CONTROL}
            >
              <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                {projectName()}
              </Text>
              <Icon name="chevron-down" size={12} tone="muted" />
            </Button>
          </SheetRow>
          <SheetRow label="频率">
            <View class="flex-row items-center gap-1.5">
              <Button
                testID="automation-every"
                onPress={() =>
                  openNativeMenu([
                    { label: "固定时间", checked: cadence().every === "time", onSelect: () => patchCadence({ every: "time" }) },
                    { label: "每隔几小时", checked: cadence().every === "hours", onSelect: () => patchCadence({ every: "hours", minute: 0 }) },
                  ])
                }
                class={SHEET_CONTROL}
              >
                <Text class="text-[13px] text-foreground">{cadence().every === "time" ? "固定时间" : "每隔几小时"}</Text>
                <Icon name="chevron-down" size={12} tone="muted" />
              </Button>
              <If when={cadence().every === "time"}>
                <Button testID="automation-hour" accessibilityLabel="选择小时" onPress={pickHour} class={SHEET_CONTROL}>
                  <Text class="text-[13px] text-foreground">{String(cadence().hour).padStart(2, "0")}</Text>
                </Button>
                <Text class="text-[13px] text-muted-foreground">:</Text>
                <Button testID="automation-minute" accessibilityLabel="选择分钟" onPress={pickMinute} class={SHEET_CONTROL}>
                  <Text class="text-[13px] text-foreground">{String(cadence().minute).padStart(2, "0")}</Text>
                </Button>
              </If>
              <If when={cadence().every === "hours"}>
                <Button testID="automation-step" accessibilityLabel="选择间隔" onPress={pickStep} class={SHEET_CONTROL}>
                  <Text class="text-[13px] text-foreground">
                    {cadence().hours === 1 ? "每小时" : `每 ${cadence().hours} 小时`}
                  </Text>
                  <Icon name="chevron-down" size={12} tone="muted" />
                </Button>
              </If>
            </View>
          </SheetRow>
          <SheetRow label="星期">
            <View class="flex-row items-center gap-1">
              <Each of={[...WEEK_ORDER]} key={(d) => d}>
                {(day) => (
                  <Button
                    testID={`automation-day-${day()}`}
                    accessibilityLabel={`星期${DAY_LABELS[day()]}`}
                    selected={cadence().days.includes(day())}
                    onPress={() => toggleDay(day())}
                    class={`h-8 w-8 items-center justify-center rounded-[8px] border-[0.5px] border-field-border ${
                      cadence().days.includes(day()) ? "bg-foreground/[0.1]" : FILL.idle
                    }`}
                  >
                    <Text
                      class={`text-[12px] ${cadence().days.includes(day()) ? "font-medium text-foreground" : "text-muted-foreground"}`}
                    >
                      {DAY_LABELS[day()]}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </SheetRow>
        </SheetCard>
        <Text testID="automation-summary" class="px-1 text-[12px] text-muted-foreground">
          {`${describeCadence(cadence())} 在 ${projectName()} 运行${cadence().days.length === EVERY_DAY.length ? "" : "，其他日子不运行"}`}
        </Text>
      </View>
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
        <SettingsGroup>
          <SettingsRow label="读取失败" description={schedulesError()}>
            <MacButton size="sm" label="重试" onPress={() => void loadSchedules()} />
          </SettingsRow>
        </SettingsGroup>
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
