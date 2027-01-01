import { Clipboard, colorScheme, effect, signal, Text, View } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { AlertDialog, Button, Input } from "nsh/base";
import type { CairnSchedule } from "../../api/types";
import { AUTOMATION_TEMPLATES, type AutomationGroup, type AutomationTemplate } from "../../lib/automation-templates";
import { t, type I18nKey } from "../../i18n";
import {
  automationTitle,
  type Cadence,
  cadenceCron,
  DAY_LABELS,
  DEFAULT_CADENCE,
  describeCadence,
  describeSchedule,
  foreignZone,
  HOUR_STEPS,
  MINUTE_STEPS,
  momentLabel,
  nextRun,
  parseCadence,
  scheduleState,
  WEEK_ORDER,
} from "../../lib/automation-cadence";
import {
  buildWebhookCurlSnippet,
  buildWebhookUrl,
  isRepoYamlSchedule,
  isWebhookSchedule,
} from "../../lib/automation-runs";
import { projectColorValue } from "../../lib/project-colors";
import { sortByTimestampDesc } from "../../lib/recency-order";
import {
  activeProjects,
  bootstrapData,
  hostConfig,
  lastWebhookReceipt,
  loadSchedules,
  schedules,
  schedulesError,
  schedulesStatus,
  settingsAutomationId,
  settingsQuery,
  showToast,
  startCoordinatorDraft,
  testWebhookAutomation,
} from "../../store/app-store";
import {
  removeAutomationResult,
  runAutomationResult,
  saveAutomationResult,
  toggleAutomationResult,
} from "../../store/app-store/settings";
import { AutomationRuns } from "./AutomationRuns";
import { AutomationTargetCard, type AutomationTargetFields } from "./AutomationWhereSection";
import { ClippedText } from "../../ui/clipped-text";
import { type FallibleAction, useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { CairnMark, Icon, projectIconName } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { MomentField, nextFullHour } from "../../ui/moment-field";
import { FieldNote, FooterFact, NumberField, SHEET_TEXTAREA, ToggleChip } from "../../ui/fields";
import { MacButton, PopUpButton, SegmentedControl, SettingsGroup, SettingsRow, SettingsIconBadge } from "../../ui/primitives";
import { CardGrid, FormSheet, gridCellClass, RowMenuButton, SectionHeader, SheetCard, SheetHeading, SheetRow, ToggleSwitch } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";

const GROUP_LABEL_KEYS: Record<AutomationGroup, I18nKey> = {
  code: "automations.group.code",
  work: "automations.group.work",
  local: "automations.group.local",
};

interface Draft extends AutomationTargetFields {
  id?: string;
  prompt: string;
  cadence: Cadence;
  zone?: string | null;
  webhook?: boolean;
  webhookUrl?: string | null;
  runsOnly?: boolean;
}

const draft = signal<Draft | null>(null);
const showAllTemplates = signal(false);
const sheetPage = signal<"rule" | "runs">("rule");

function newAutomation(template?: AutomationTemplate) {
  sheetPage.set("rule");
  draft.set({
    todoId: null,
    projectId: null,
    machineId: null,
    modelChoice: null,
    reportThreadId: null,
    reportProjectId: null,
    reportToCoordinator: false,
    maxRunMs: null,
    prompt: template ? template.prompt : "",
    cadence: template?.cadence ?? DEFAULT_CADENCE,
  });
}

export function newAutomationMenu(): MenuItem[] {
  return [
    { label: t("automations.createManual"), symbol: "pencil", onSelect: () => newAutomation() },
    {
      label: t("automations.createAi"),
      symbol: "sparkles",
      onSelect: () => startCoordinatorDraft(t("automations.aiDraftPrompt")),
    },
  ];
}

function resolvedWebhookUrl(schedule: CairnSchedule): string | null {
  if (schedule.webhookUrl) return schedule.webhookUrl;
  const host = hostConfig();
  if (host && schedule.webhookToken) return buildWebhookUrl(host.url, schedule.webhookToken);
  return null;
}

function editAutomation(schedule: CairnSchedule) {
  sheetPage.set(isEditable(schedule) ? "rule" : "runs");
  const reportThreadId = schedule.reportThreadId ?? null;
  const coordThreadId = bootstrapData()?.coordinatorChief?.threadId ?? null;
  const matched = reportThreadId
    ? (bootstrapData()?.chiefThreads ?? []).find((th) => th.id === reportThreadId) ?? null
    : null;
  const reportToCoordinator = Boolean(reportThreadId && coordThreadId && reportThreadId === coordThreadId);
  const reportProjectId = !reportToCoordinator ? (matched?.projectId ?? null) : null;
  draft.set({
    id: schedule.id,
    todoId: schedule.todoId,
    projectId: schedule.projectId,
    machineId: schedule.machineId ?? null,
    modelChoice: schedule.modelChoice ?? null,
    reportThreadId,
    reportProjectId,
    reportToCoordinator,
    maxRunMs: schedule.maxRunMs ?? null,
    prompt: schedule.prompt,
    cadence: scheduleCadence(schedule) ?? DEFAULT_CADENCE,
    zone: schedule.kind === "cron" ? foreignZone(schedule.tz) : null,
    webhook: isWebhookSchedule(schedule),
    webhookUrl: resolvedWebhookUrl(schedule),
    runsOnly: !isEditable(schedule),
  });
}

function scheduleCadence(schedule: CairnSchedule): Cadence | null {
  if (schedule.kind === "once") return { ...DEFAULT_CADENCE, every: "once", at: schedule.at };
  return schedule.kind === "cron" ? parseCadence(schedule.cron) : null;
}

function isEditable(schedule: CairnSchedule): boolean {
  return !isRepoYamlSchedule(schedule) && (isWebhookSchedule(schedule) || scheduleCadence(schedule) !== null);
}

function AutomationRow(props: { schedule: CairnSchedule; action: FallibleAction<string> }) {
  const s = () => props.schedule;
  const repoYaml = () => isRepoYamlSchedule(s());
  const webhook = () => isWebhookSchedule(s());
  const editable = () => isEditable(s());
  const state = () => scheduleState(s());
  const rawError = () => (state().failed ? s().lastRunError || s().pausedReason : null);
  const where = () => s().todo?.title ?? s().thread?.projectName ?? "Coordinator";
  const confirmDelete = async () => {
    const answer = await AlertDialog.show({
      title: t("automations.deleteTitle"),
      description: automationTitle(s().prompt) || where(),
      actions: [
        { id: "cancel", label: t("automations.cancel"), role: "cancel" },
        { id: "delete", label: t("automations.delete"), role: "destructive" },
      ],
    });
    if (answer.action === "delete") {
      await props.action.run(() => removeAutomationResult(s().id), {
        key: `delete:${s().id}`,
        fallbackError: t("automations.actionFailed"),
      });
    }
  };
  return (
    <View
      testID={`automation-row-${s().id}`}
      class="min-h-[54px] flex-row items-center gap-3 border-b-[0.5px] border-hairline py-2 last:border-b-0"
    >
      <Button
        testID={`automation-open-${s().id}`}
        onPress={() => editAutomation(s())}
        class={`min-w-0 flex-1 flex-row items-center gap-3 ${s().enabled ? "" : "opacity-60"}`}
      >
        <SettingsIconBadge icon="clock" size={22} />
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-1.5">
            <ClippedText class="text-[13px] text-foreground" text={automationTitle(s().prompt) || where()} />
            <If when={repoYaml()}>
              <View testID={`automation-yaml-badge-${s().id}`} class="rounded-full bg-foreground/[0.08] px-1.5 py-0.5">
                <Text class="text-[10px] font-medium text-muted-foreground">{t("automations.yamlBadge")}</Text>
              </View>
            </If>
            <If when={webhook()}>
              <View testID={`automation-webhook-badge-${s().id}`} class="rounded-full bg-accent/15 px-1.5 py-0.5">
                <Text class="text-[10px] font-medium text-accent">{t("automations.webhookBadge")}</Text>
              </View>
            </If>
          </View>
          <Text
            class="text-[12px] text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {`${describeSchedule(s())} · ${where()}`}
            <If when={state().text.length > 0}>
              <Text class={state().failed ? "text-status-error" : ""}>{` · ${state().text}`}</Text>
            </If>
          </Text>
        </View>
      </Button>
      <ToggleSwitch
        testID={`automation-toggle-${s().id}`}
        checked={s().enabled}
        disabled={props.action.pending()}
        accessibilityLabel={t("automations.enableLabel", { name: automationTitle(s().prompt) || where() })}
        onChange={(on) =>
          void props.action.run(() => toggleAutomationResult(s().id, on), {
            key: `toggle:${s().id}`,
            fallbackError: t("automations.actionFailed"),
          })
        }
      />
      <RowMenuButton
        testID={`automation-menu-${s().id}`}
        accessibilityLabel={t("automations.moreActions")}
        menu={() => [
          {
            label: t("automations.runNow"),
            symbol: "play",
            disabled: props.action.pending(),
            onSelect: () =>
              void props.action.run(() => runAutomationResult(s().id), {
                key: `run:${s().id}`,
                fallbackError: t("automations.actionFailed"),
              }),
          },
          { label: t("automations.edit"), symbol: "pencil", disabled: !editable(), onSelect: () => editAutomation(s()) },
          ...(rawError()
            ? [
                {
                  label: t("automations.viewError"),
                  symbol: "exclamationmark.triangle",
                  onSelect: () =>
                    void AlertDialog.show({
                      title: state().text.split("：")[0]!,
                      description: rawError()!,
                      actions: [{ id: "ok", label: t("automations.ok"), role: "cancel" }],
                    }),
                } as const,
              ]
            : []),
          { type: "separator" },
          {
            label: t("automations.delete"),
            symbol: "trash",
            destructive: true,
            disabled: props.action.pending(),
            onSelect: () => void confirmDelete(),
          },
        ]}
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
              <Icon name={t().icon} size={16} tone="brand-linear" />
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <ClippedText class="text-[13px] font-medium text-foreground" text={t().title} />
              <ClippedText class="text-[12px] text-muted-foreground" text={describeCadence(t().cadence)} />
            </View>
            <View class="opacity-0 group-hover:opacity-100">
              <Icon name="plus" size={16} tone="muted" />
            </View>
          </Button>
        )}
      </Each>
    </CardGrid>
  );
}

function WebhookEditorBlock(props: { webhookUrl: string | null }) {
  const testAction = useFallibleAction();
  const url = () => props.webhookUrl;
  const receipt = () => {
    const r = lastWebhookReceipt();
    return r && url() && r.url === url() ? r : null;
  };

  return (
    <SheetCard>
      <View testID="automation-webhook-editor" class="px-3.5 py-3 gap-2.5">
        <Text class="text-[12px] font-medium text-foreground">{t("automations.webhookUrlLabel")}</Text>
        <If when={Boolean(url())}>
          <View class="rounded-[8px] border-[0.5px] border-hairline bg-foreground/[0.03] px-2.5 py-2">
            <Text testID="automation-webhook-url" class="font-mono text-[11px] text-foreground">
              {url()}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <MacButton
              testID="automation-webhook-copy"
              label={t("automations.webhookCopyUrl")}
              onPress={() => {
                const u = url();
                if (!u) return;
                void Clipboard.writeText(u);
                showToast(t("automations.webhookCopied"), { tone: "ok" });
              }}
            />
            <MacButton
              testID="automation-webhook-copy-curl"
              label={t("automations.webhookCopyCurl")}
              onPress={() => {
                const u = url();
                if (!u) return;
                void Clipboard.writeText(buildWebhookCurlSnippet(u));
                showToast(t("automations.webhookCopied"), { tone: "ok" });
              }}
            />
            <Button
              testID="automation-webhook-test"
              disabled={testAction.pending()}
              onPress={() => {
                const u = url();
                if (u) void testAction.run(() => testWebhookAutomation(u), { fallbackError: t("automations.actionFailed") });
              }}
              class={`h-7 flex-row items-center gap-1.5 rounded-[7px] px-2.5 ${FILL.idle}`}
            >
              <Icon name="play" size={12} tone="fg" />
              <Text class="text-[12px] text-foreground">{t("automations.webhookTest")}</Text>
            </Button>
          </View>
          <InlineErrorSlot compact testID="automation-webhook-error" message={testAction.error()} onDismiss={testAction.clearError} />
          <If when={Boolean(receipt())}>
            <Text
              testID="automation-webhook-receipt"
              class={`font-mono text-[11px] ${receipt()?.ok ? "text-status-running" : "text-status-error"}`}
            >
              {`HTTP ${receipt()?.status ?? 0} ${receipt()?.body ?? ""}`.trim()}
            </Text>
          </If>
        </If>
        <If when={!url()}>
          <Text testID="automation-webhook-pending" class="text-[12px] text-muted-foreground">
            {t("automations.webhookPendingHint")}
          </Text>
        </If>
      </View>
    </SheetCard>
  );
}

function AutomationSheet() {
  const current = () => draft() ?? { projectId: null, prompt: "", cadence: DEFAULT_CADENCE };
  const saveAction = useFallibleAction({ resetOn: () => [draft()?.id, draft()?.prompt] });
  const cadence = () => current().cadence;
  const patch = (next: Partial<Draft>) => draft.set({ ...current(), ...next });
  const patchCadence = (next: Partial<Cadence>) => patch({ cadence: { ...cadence(), ...next } });
  const projectName = () => (bootstrapData()?.projects ?? []).find((p) => p.id === current().projectId)?.name ?? "Coordinator";
  const toggleDay = (day: number) => {
    const days = cadence().days.includes(day) ? cadence().days.filter((d) => d !== day) : [...cadence().days, day];
    if (days.length > 0) patchCadence({ days });
  };
  const submit = async () => {
    const saved = await saveAction.run(
      () =>
        saveAutomationResult({
          id: current().id,
          todoId: current().todoId ?? null,
          projectId: current().projectId,
          machineId: current().machineId ?? null,
          modelChoice: current().modelChoice ?? null,
          reportThreadId: current().reportThreadId ?? null,
          reportProjectId: current().reportProjectId ?? null,
          reportToCoordinator: current().reportToCoordinator ?? false,
          maxRunMs: current().maxRunMs ?? null,
          prompt: current().prompt,
          ...(current().webhook
            ? { kind: "webhook" as const }
            : cadence().every === "once"
              ? { at: cadence().at ?? undefined }
              : { cron: cadenceCron(cadence()), tz: current().zone ?? undefined }),
        }),
      { fallbackError: t("automations.saveFailed") },
    );
    if (saved) draft.set(null);
  };
  const chooseEvery = (every: string) => {
    if (every === "webhook") {
      patch({ webhook: true });
      return;
    }
    patch({ webhook: false });
    if (every === "once") patchCadence({ every: "once", at: cadence().at ?? nextFullHour() });
    if (every === "minutes") patchCadence({ every: "minutes", minutes: cadence().minutes ?? MINUTE_STEPS[0] });
    if (every === "hours") patchCadence({ every: "hours", minute: 0 });
    if (every === "time") patchCadence({ every: "time" });
  };
  const upcoming = () => nextRun(cadence());

  return (
    <FormSheet
      testID="automation-sheet"
      open={draft() !== null}
      icon={<SettingsIconBadge icon="clock" size={24} />}
      title={current().runsOnly ? automationTitle(current().prompt) : current().id ? t("automations.sheetTitleEdit") : t("automations.sheetTitleNew")}
      named={current().runsOnly}
      headerAccessory={
        <If when={current().id && !current().runsOnly}>
          <SegmentedControl
            testIDPrefix="automation-page"
            size="sm"
            value={sheetPage()}
            options={[
              { id: "rule", label: t("automations.pageRule") },
              { id: "runs", label: t("automations.runsHeading") },
            ]}
            onChange={(id) => sheetPage.set(id === "runs" ? "runs" : "rule")}
          />
        </If>
      }
      confirm={current().runsOnly ? undefined : saveAction.pending() ? t("automations.confirmSaving") : current().id ? t("automations.confirmSave") : t("automations.confirmCreate")}
      busy={saveAction.pending()}
      disabled={current().prompt.trim().length === 0 || (!current().webhook && upcoming() === null)}
      error={saveAction.error()}
      onDismissError={saveAction.clearError}
      footer={
        <If when={cadence().every === "once" || current().zone || current().runsOnly ? null : upcoming()}>
          {(at) => <FooterFact testID="automation-next" icon="clock" label={t("automations.nextRun")} value={momentLabel(at())} />}
        </If>
      }
      onConfirm={() => void submit()}
      onClose={() => {
        saveAction.clearError();
        draft.set(null);
      }}
    >
      <If when={sheetPage() === "rule"}>
      <AutomationTargetCard current={current} patch={patch} />
      <SheetHeading label={t("automations.whatHeading")} />
      <Input
        testID="automation-prompt"
        multiline
        autoFocus
        value={current().prompt}
        onChange={(e) => patch({ prompt: e.value })}
        placeholder={t("automations.whatPlaceholder")}
        style={{ borderCurve: "continuous" }}
        class={`min-h-[88px] max-h-[200px] ${SHEET_TEXTAREA}`}
      />
      <SheetHeading label={t("automations.whenHeading")}>
        <SegmentedControl
          testIDPrefix="automation-every"
          value={current().webhook ? "webhook" : cadence().every}
          options={[
            { id: "once", label: t("automations.everyOnce") },
            { id: "minutes", label: t("automations.everyMinutes") },
            { id: "hours", label: t("automations.everyHours") },
            { id: "time", label: t("automations.everyTime") },
            { id: "webhook", label: t("automations.triggerWebhook") },
          ]}
          onChange={chooseEvery}
        />
      </SheetHeading>
      <If when={Boolean(current().webhook)}>
        <WebhookEditorBlock webhookUrl={current().webhookUrl ?? null} />
      </If>
      <If when={!current().webhook}>
      <SheetCard>
        <View class="h-[52px] flex-row items-center gap-3">
          <If when={cadence().every === "once"}>
            <Text class="flex-1 text-[13px] text-foreground">{t("automations.dateTime")}</Text>
            <MomentField testID="automation-at" value={cadence().at ?? nextFullHour()} withDate onChange={(at) => patchCadence({ at })} />
          </If>
          <If when={cadence().every !== "once"}>
            <Text class="text-[13px] text-foreground">{t("automations.weekdays")}</Text>
            <View class="flex-1 flex-row items-center gap-1">
              <Each of={[...WEEK_ORDER]} key={(d) => d}>
                {(day) => (
                  <ToggleChip
                    testID={`automation-day-${day()}`}
                    accessibilityLabel={t("automations.weekdayLabel", { day: DAY_LABELS[day()] })}
                    label={DAY_LABELS[day()]!}
                    selected={cadence().days.includes(day())}
                    onPress={() => toggleDay(day())}
                  />
                )}
              </Each>
            </View>
            <If when={cadence().every === "minutes"}>
              <FieldNote text={t("automations.intervalPrefix")} />
              <NumberField
                testID="automation-minute-step"
                accessibilityLabel={t("automations.minuteIntervalLabel")}
                icon="clock"
                value={cadence().minutes ?? MINUTE_STEPS[0]}
                steps={MINUTE_STEPS}
                onChange={(minutes) => patchCadence({ minutes })}
              />
              <FieldNote text={t("automations.minuteIntervalSuffix")} />
            </If>
            <If when={cadence().every === "hours"}>
              <FieldNote text={t("automations.intervalPrefix")} />
              <NumberField
                testID="automation-step"
                accessibilityLabel={t("automations.intervalLabel")}
                icon="hourglass"
                value={cadence().hours}
                steps={HOUR_STEPS}
                onChange={(hours) => patchCadence({ hours })}
              />
              <FieldNote text={t("automations.intervalSuffix")} />
            </If>
            <If when={cadence().every === "time"}>
              <FieldNote text={t("automations.timeLabel")} />
              <MomentField
                testID="automation-time"
                value={new Date(2026, 0, 5, cadence().hour, cadence().minute).getTime()}
                onChange={(at) => patchCadence({ hour: new Date(at).getHours(), minute: new Date(at).getMinutes() })}
              />
            </If>
          </If>
        </View>
      </SheetCard>
      </If>
      <If when={!current().webhook && upcoming() === null}>
        <Text testID="automation-pick-future" class="px-3.5 pt-2.5 text-[12px] text-muted-foreground">{t("automations.pickFuture")}</Text>
      </If>
      </If>
      <If when={sheetPage() === "runs" ? current().id : undefined}>{(id) => <AutomationRuns scheduleId={id()} />}</If>
    </FormSheet>
  );
}

export function AutomationsSection() {
  const rowAction = useFallibleAction<string>();
  effect(() => {
    const targetId = settingsAutomationId();
    if (!targetId) return;
    const match = schedules().find((s) => s.id === targetId);
    if (!match) return;
    settingsAutomationId.set(null);
    editAutomation(match);
  });
  const matches = (text: string) => text.toLowerCase().includes(settingsQuery().trim().toLowerCase());
  const mine = () =>
    sortByTimestampDesc(
      schedules().filter((s) => matches(`${s.prompt} ${s.todo?.title ?? ""} ${s.thread?.projectName ?? ""}`)),
      (s) => s.lastRunAt ?? s.createdAt,
      (s) => s.id,
    );
  const templates = () => AUTOMATION_TEMPLATES.filter((t) => matches(`${t.title} ${t.prompt}`));
  const expanded = () => showAllTemplates() || settingsQuery().trim().length > 0;
  const groups = () =>
    (["code", "work", "local"] as const)
      .map((group) => ({ group, items: templates().filter((item) => item.group === group) }))
      .filter((g) => g.items.length > 0);
  return (
    <View testID="settings-automations-section" class="gap-5">
      <If when={schedulesStatus() === "loading"}>
        <SkeletonRows label={t("automations.loading")} />
      </If>
      <InlineErrorSlot
        testID="automations-load-error"
        message={schedulesStatus() === "error" ? t("automations.loadError") : null}
        detail={schedulesError()}
        onRetry={() => void loadSchedules()}
      />
      <If when={mine().length > 0}>
        <View>
          <SectionHeader title={t("automations.mineHeading")} />
          <SettingsGroup>
            <Each of={mine()} key={(s) => s.id}>
              {(s) => <AutomationRow schedule={s()} action={rowAction} />}
            </Each>
          </SettingsGroup>
          <InlineErrorSlot
            compact
            slotHeight={36}
            slotTestID="automations-action-error-slot"
            testID="automations-action-error"
            message={rowAction.error()}
            onDismiss={rowAction.clearError}
          />
        </View>
      </If>
      <If when={!expanded()}>
        <View>
          <SectionHeader
            title={t("automations.recommended")}
            action={{
              label: t("automations.seeAll"),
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
              <SectionHeader title={t(GROUP_LABEL_KEYS[g().group])} />
              <TemplateGrid templates={g().items} />
            </View>
          )}
        </Each>
        <If when={groups().length === 0 && mine().length === 0}>
          <Text class="py-10 text-center text-[13px] text-muted-foreground">{t("automations.emptyMatch")}</Text>
        </If>
      </If>
      <AutomationSheet />
    </View>
  );
}
