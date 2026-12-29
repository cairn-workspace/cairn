import { colorScheme, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../i18n";
import {
  AUTOMATION_RUN_LIMIT_PRESETS,
  type AutomationModelChoice,
  type AutomationWhereTarget,
  buildWhereTargets,
  filterWhereTargets,
  formatRunLimit,
  modelChoiceKey,
  whereTargetSummaryKey,
} from "../../lib/automation-form";
import { projectColorValue } from "../../lib/project-colors";
import { bootstrapData, pickableModelGroups } from "../../store/app-store";
import { ClippedText } from "../../ui/clipped-text";
import { CairnMark, Icon, projectIconName } from "../../ui/icons";
import { PopUpButton } from "../../ui/primitives";
import { SheetCard, SheetRow } from "../../ui/settings-parts";

export interface AutomationTargetFields {
  todoId?: string | null;
  projectId: string | null;
  machineId?: string | null;
  modelChoice?: AutomationModelChoice | null;
  reportThreadId?: string | null;
  reportProjectId?: string | null;
  reportToCoordinator?: boolean;
  maxRunMs?: number | null;
}

const targetId = (x: AutomationWhereTarget) =>
  x.kind === "coordinator" ? "coordinator" : x.kind === "project" ? x.projectId : x.todoId;
const targetLabel = (x: AutomationWhereTarget) =>
  x.kind === "coordinator" ? "Coordinator" : x.kind === "project" ? x.name : `${x.title} - ${x.projectName}`;

export function AutomationTargetCard(props: {
  current: () => AutomationTargetFields;
  patch: (next: Partial<AutomationTargetFields>) => void;
}) {
  const whereQuery = signal("");
  const projects = () => (bootstrapData()?.projects ?? []).filter((p) => !p.archivedAt);
  const todos = () => (bootstrapData()?.todos ?? []).filter((x) => !x.archivedAt);
  const filtered = () => filterWhereTargets(buildWhereTargets(projects(), todos()), whereQuery());
  const selTodo = () => todos().find((x) => x.id === props.current().todoId) ?? null;
  const selProj = () => projects().find((p) => p.id === props.current().projectId) ?? null;
  const curTarget = (): AutomationWhereTarget => {
    const td = selTodo();
    if (td) {
      const pn = projects().find((p) => p.id === td.projectId)?.name ?? "";
      return { kind: "todo", todoId: td.id, projectId: td.projectId ?? "", title: td.title, projectName: pn };
    }
    const pr = selProj();
    return pr ? { kind: "project", projectId: pr.id, name: pr.name } : { kind: "coordinator" };
  };
  const whereVal = () => {
    const x = curTarget();
    return x.kind === "todo" ? (x.projectName ? `${x.title} (${x.projectName})` : x.title) : x.kind === "project" ? x.name : "Coordinator";
  };
  const pickWhere = (x: AutomationWhereTarget) => {
    whereQuery.set("");
    if (x.kind === "todo") {
      props.patch({ todoId: x.todoId, projectId: x.projectId, reportThreadId: null, reportProjectId: null, reportToCoordinator: false });
    } else if (x.kind === "project") {
      props.patch({ todoId: null, projectId: x.projectId });
    } else {
      props.patch({ todoId: null, projectId: null });
    }
  };
  const machines = () => bootstrapData()?.machines ?? [];
  const machineVal = () => machines().find((m) => m.id === props.current().machineId)?.name ?? t("automations.machineAuto");
  const models = () =>
    pickableModelGroups().flatMap((g) => g.models.map((m) => ({ provider: g.key, modelId: m.id, label: `${g.label} / ${m.label}` })));
  const modelVal = () => {
    const c = props.current().modelChoice;
    if (!c) return t("automations.modelDefault");
    return models().find((m) => m.provider === c.provider && m.modelId === c.modelId)?.label ?? `${c.provider}/${c.modelId}`;
  };
  const reportVal = () =>
    props.current().reportToCoordinator
      ? "Coordinator"
      : (projects().find((p) => p.id === props.current().reportProjectId)?.name ?? t("automations.reportDefault"));

  return (
    <SheetCard>
      <SheetRow label={t("automations.whereLabel")}>
        <PopUpButton
          testID="automation-project"
          accessibilityLabel={t("automations.whereLabel")}
          look="plain"
          icon={
            selTodo() ? (
              <Icon name="check-circle" size={16} tone="fg" />
            ) : selProj() ? (
              <Icon name={projectIconName(selProj()!.icon, selProj()!.name)} size={16} tone="fg" color={projectColorValue(selProj()!.color, colorScheme() === "dark")} />
            ) : (
              <CairnMark size={16} tone="fg" />
            )
          }
          value={whereVal()}
          items={() => [
            { label: "Coordinator", checked: !props.current().todoId && !props.current().projectId, onSelect: () => pickWhere({ kind: "coordinator" }) },
            ...projects().map((p) => ({ label: p.name, checked: !props.current().todoId && p.id === props.current().projectId, onSelect: () => pickWhere({ kind: "project", projectId: p.id, name: p.name }) })),
            ...(todos().length > 0 ? [{ type: "separator" as const }] : []),
            ...todos().map((td) => {
              const pn = projects().find((p) => p.id === td.projectId)?.name ?? "";
              return { label: pn ? `${td.title} - ${pn}` : td.title, checked: props.current().todoId === td.id, onSelect: () => pickWhere({ kind: "todo", todoId: td.id, projectId: td.projectId ?? "", title: td.title, projectName: pn }) };
            }),
          ]}
        />
      </SheetRow>
      <View class="gap-1.5 border-b-[0.5px] border-hairline pb-2.5 pt-1">
        <Input
          testID="automation-where-search"
          value={whereQuery()}
          onChange={(e) => whereQuery.set(e.value)}
          placeholder={t("automations.whereSearchPlaceholder")}
          class="h-7 rounded-[7px] bg-foreground/[0.05] px-2.5 text-[12px] text-foreground"
        />
        <If when={whereQuery().trim().length > 0}>
          <View testID="automation-where-results" class="max-h-[120px] gap-0.5 rounded-[7px] bg-foreground/[0.04] p-1">
            <If when={filtered().length === 0}>
              <Text class="px-2 py-1 text-[12px] text-muted-foreground">{t("automations.whereNoMatches")}</Text>
            </If>
            <Each of={filtered()} key={(x) => `${x.kind}:${targetId(x)}`}>
              {(x) => (
                <Button testID={`automation-where-option-${targetId(x())}`} onPress={() => pickWhere(x())} class="flex-row items-center gap-2 rounded-[6px] px-2 py-1 hover:bg-foreground/[0.085]">
                  <ClippedText class="flex-1 text-[12px] text-foreground" text={targetLabel(x())} />
                </Button>
              )}
            </Each>
          </View>
        </If>
        <Text testID="automation-where-note" class="text-[11px] text-muted-foreground">{t(whereTargetSummaryKey(curTarget()))}</Text>
      </View>
      <If when={!props.current().todoId}>
        <SheetRow label={t("automations.reportLabel")}>
          <PopUpButton
            testID="automation-report"
            accessibilityLabel={t("automations.reportLabel")}
            look="plain"
            icon={<Icon name="message-circle" size={16} tone="fg" />}
            value={reportVal()}
            items={() => [
              { label: t("automations.reportDefault"), checked: !props.current().reportToCoordinator && !props.current().reportProjectId, onSelect: () => props.patch({ reportThreadId: null, reportProjectId: null, reportToCoordinator: false }) },
              { label: "Coordinator", checked: Boolean(props.current().reportToCoordinator), onSelect: () => props.patch({ reportThreadId: null, reportProjectId: null, reportToCoordinator: true }) },
              ...projects().map((p) => ({ label: p.name, checked: props.current().reportProjectId === p.id, onSelect: () => props.patch({ reportThreadId: null, reportProjectId: p.id, reportToCoordinator: false }) })),
            ]}
          />
        </SheetRow>
      </If>
      <SheetRow label={t("automations.modelLabel")}>
        <PopUpButton
          testID="automation-model"
          accessibilityLabel={t("automations.modelLabel")}
          look="plain"
          icon={<Icon name="sparkles" size={16} tone="fg" />}
          value={modelVal()}
          items={() => [
            { label: t("automations.modelDefault"), checked: !props.current().modelChoice, onSelect: () => props.patch({ modelChoice: null }) },
            ...models().map((m) => ({ label: m.label, checked: modelChoiceKey(props.current().modelChoice) === modelChoiceKey({ provider: m.provider, modelId: m.modelId, thinkingLevel: null }), onSelect: () => props.patch({ modelChoice: { provider: m.provider, modelId: m.modelId, thinkingLevel: null } }) })),
          ]}
        />
      </SheetRow>
      <SheetRow label={t("automations.limitLabel")}>
        <PopUpButton
          testID="automation-limit"
          accessibilityLabel={t("automations.limitLabel")}
          look="plain"
          icon={<Icon name="hourglass" size={16} tone="fg" />}
          value={formatRunLimit(props.current().maxRunMs) ?? t("automations.limitNone")}
          items={() => [
            { label: t("automations.limitNone"), checked: !props.current().maxRunMs, onSelect: () => props.patch({ maxRunMs: null }) },
            ...AUTOMATION_RUN_LIMIT_PRESETS.map((ms) => ({ label: formatRunLimit(ms) ?? "", checked: props.current().maxRunMs === ms, onSelect: () => props.patch({ maxRunMs: ms }) })),
          ]}
        />
      </SheetRow>
      <SheetRow label={t("automations.machineLabel")}>
        <PopUpButton
          testID="automation-machine"
          accessibilityLabel={t("automations.machineLabel")}
          look="plain"
          icon={<Icon name="monitor" size={16} tone="fg" />}
          value={machineVal()}
          items={() => [
            { label: t("automations.machineAuto"), checked: !props.current().machineId, onSelect: () => props.patch({ machineId: null }) },
            ...machines().filter((m) => m.online).map((m) => ({ label: m.name ?? m.id, checked: m.id === props.current().machineId, onSelect: () => props.patch({ machineId: m.id }) })),
          ]}
        />
      </SheetRow>
    </SheetCard>
  );
}
