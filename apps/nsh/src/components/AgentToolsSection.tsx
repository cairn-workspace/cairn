import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { CAIRN_API_OPS, type CairnApiOpDef } from "../../../../packages/shared/src/client-api/index";
import type { AgentPolicyRisk, AgentToolGroupId, AgentToolsSettings } from "../api/settings-and-integrations";
import { t, type I18nKey } from "../i18n";
import { animateLayout } from "../lib/animate-layout";
import { showToast } from "../lib/toast";
import {
  agentToolsPendingGroups,
  agentToolsState,
  loadAgentTools,
  toggleAgentToolGroup,
  type AgentToolsLoadState,
} from "../store/agent-tools";
import { InlineError } from "../ui/feedback";
import { FoldChevron } from "../ui/fold-chevron";
import { SkeletonRows } from "../ui/loading";
import { SettingsGroup, SettingsRow, Tag } from "../ui/primitives";
import { ToggleSwitch } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";
import { TABULAR_STYLE } from "../ui/typography-tokens";

export interface AgentToolGroupMeta {
  id: AgentToolGroupId;
  labelKey: I18nKey;
  descKey: I18nKey;
  risk: Extract<AgentPolicyRisk, "low" | "confirm">;
}

export interface AgentToolOpItem {
  id: string;
  summary: string;
}

export const AGENT_TOOL_GROUPS: readonly AgentToolGroupMeta[] = [
  {
    id: "read-settings",
    labelKey: "settings.agentTools.group.readSettings.label",
    descKey: "settings.agentTools.group.readSettings.desc",
    risk: "low",
  },
  {
    id: "switch-runtime",
    labelKey: "settings.agentTools.group.switchRuntime.label",
    descKey: "settings.agentTools.group.switchRuntime.desc",
    risk: "low",
  },
  {
    id: "workspace-ops",
    labelKey: "settings.agentTools.group.workspaceOps.label",
    descKey: "settings.agentTools.group.workspaceOps.desc",
    risk: "low",
  },
  {
    id: "confirm-actions",
    labelKey: "settings.agentTools.group.confirmActions.label",
    descKey: "settings.agentTools.group.confirmActions.desc",
    risk: "confirm",
  },
];

export function groupAgentToolOps(
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): Readonly<Record<AgentToolGroupId, readonly AgentToolOpItem[]>> {
  const grouped: Record<AgentToolGroupId, AgentToolOpItem[]> = {
    "read-settings": [],
    "switch-runtime": [],
    "workspace-ops": [],
    "confirm-actions": [],
  };
  for (const op of ops) {
    if (op.agentPolicy.risk === "forbid") continue;
    grouped[op.agentPolicy.group].push({ id: op.id, summary: op.summary });
  }
  return grouped;
}

export const AGENT_TOOL_GROUP_OPS: Readonly<Record<AgentToolGroupId, readonly AgentToolOpItem[]>> =
  groupAgentToolOps();

function ReadyBody(props: {
  settings: AgentToolsSettings;
  pending: ReadonlySet<AgentToolGroupId>;
  onToggle: (group: AgentToolGroupId, enabled: boolean) => void;
}) {
  const expandedGroups = signal<ReadonlySet<AgentToolGroupId>>(new Set());
  const enabledCount = () =>
    AGENT_TOOL_GROUPS.filter((g) => Boolean(props.settings.groups[g.id])).length;

  const toggleExpanded = (group: AgentToolGroupId) => {
    animateLayout("fold");
    expandedGroups.update((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  };

  return (
    <View testID="agent-tools-ready" class="gap-2.5">
      <SettingsGroup
        title={t("settings.agentTools.groupsTitle")}
        note={t("settings.agentTools.enabledCount", {
          enabled: enabledCount(),
          total: AGENT_TOOL_GROUPS.length,
        })}
      >
        <Each of={AGENT_TOOL_GROUPS} key={(item) => item.id}>
          {(item) => {
            const ops = AGENT_TOOL_GROUP_OPS[item().id];
            const checked = () => Boolean(props.settings.groups[item().id]);
            const busy = () => props.pending.has(item().id);
            const expanded = () => expandedGroups().has(item().id);
            return (
              <View
                testID={`agent-tools-group-${item().id}`}
                class="border-b-[0.5px] border-hairline last:border-b-0"
              >
                <SettingsRow
                  label={t(item().labelKey)}
                  description={t(item().descKey)}
                  bordered={false}
                >
                  <View class="flex-row items-center gap-2">
                    <If when={item().risk === "confirm"}>
                      <Tag
                        testID={`agent-tools-risk-${item().id}`}
                        label={t("settings.agentTools.risk.confirm")}
                      />
                    </If>
                    <If when={ops.length > 0}>
                      <Button
                        testID={`agent-tools-expand-${item().id}`}
                        accessibilityLabel={t("settings.agentTools.toggleOpsA11y", {
                          group: t(item().labelKey),
                          count: ops.length,
                        })}
                        onPress={() => toggleExpanded(item().id)}
                        style={{ borderCurve: "continuous" }}
                        class={`h-[22px] shrink-0 flex-row items-center gap-0.5 rounded-[6px] px-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}
                      >
                        <Text
                          testID={`agent-tools-count-${item().id}`}
                          class="text-[11px] leading-[16px] text-muted-foreground"
                          style={TABULAR_STYLE}
                        >
                          {t("settings.agentTools.opsCount", { count: ops.length })}
                        </Text>
                        <FoldChevron open={expanded()} size={12} />
                      </Button>
                    </If>
                    <ToggleSwitch
                      testID={`agent-tools-toggle-${item().id}`}
                      accessibilityLabel={t(item().labelKey)}
                      checked={checked()}
                      disabled={busy()}
                      onChange={(next) => props.onToggle(item().id, next)}
                    />
                  </View>
                </SettingsRow>
                <If when={expanded() && ops.length > 0}>
                  <View
                    testID={`agent-tools-ops-${item().id}`}
                    class="mb-2.5 rounded-[10px] bg-foreground/[0.03] px-3 py-1.5"
                    style={{ borderCurve: "continuous" }}
                  >
                    <Each of={ops} key={(op) => op.id}>
                      {(op) => (
                        <View
                          testID={`agent-tools-op-${op().id}`}
                          class="flex-row items-baseline justify-between gap-3 py-1.5 border-b-[0.5px] border-hairline/60 last:border-b-0"
                        >
                          <Text class="flex-1 min-w-0 text-[12px] leading-[17px] text-foreground/85">
                            {op().summary}
                          </Text>
                          <Text
                            class="shrink-0 font-mono text-[11px] leading-[16px] text-muted-foreground"
                            style={{ numberOfLines: 1 }}
                          >
                            {op().id}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </SettingsGroup>

      <Text
        testID="agent-tools-safety-footnote"
        class="px-3.5 text-[12px] leading-[17px] text-muted-foreground"
      >
        {t("settings.agentTools.safetyFootnote")}
      </Text>
    </View>
  );
}

export function AgentToolsSection(props: {
  state?: () => AgentToolsLoadState;
  pendingGroups?: () => ReadonlySet<AgentToolGroupId>;
  onToggle?: (group: AgentToolGroupId, enabled: boolean) => Promise<string | null> | void;
  onRetry?: () => void;
}) {
  const currentState = () => (props.state ? props.state() : agentToolsState());
  const currentPending = () => (props.pendingGroups ? props.pendingGroups() : agentToolsPendingGroups());
  const errorMessage = () => {
    const s = currentState();
    return s.status === "error" ? s.message : null;
  };
  const readySettings = () => {
    const s = currentState();
    return s.status === "ready" ? s.settings : null;
  };

  const handleToggle = async (group: AgentToolGroupId, enabled: boolean) => {
    const problem = props.onToggle
      ? await props.onToggle(group, enabled)
      : await toggleAgentToolGroup(group, enabled);
    if (typeof problem === "string" && problem.length > 0) {
      showToast(t("settings.agentTools.updateError", { error: problem }), { tone: "error" });
    }
  };

  const handleRetry = () => {
    if (props.onRetry) props.onRetry();
    else void loadAgentTools({ force: true });
  };

  return (
    <View testID="agent-tools-section" class="gap-4">
      <Text testID="agent-tools-subtitle" class="px-3.5 text-[12px] leading-[18px] text-muted-foreground">
        {t("settings.agentTools.subtitle")}
      </Text>

      <If when={currentState().status === "loading"}>
        <View testID="agent-tools-loading" class="gap-4">
          <SettingsGroup title={t("settings.agentTools.groupsTitle")}>
            <SkeletonRows inGroup count={4} icon={false} label={t("settings.agentTools.loading")} />
          </SettingsGroup>
        </View>
      </If>

      <If when={errorMessage()}>
        {(detail) => (
          <InlineError
            testID="agent-tools-load-error"
            message={t("settings.agentTools.loadError")}
            detail={detail()}
            onRetry={handleRetry}
          />
        )}
      </If>

      <If when={readySettings()}>
        {(settings) => (
          <ReadyBody
            settings={settings()}
            pending={currentPending()}
            onToggle={(group, enabled) => void handleToggle(group, enabled)}
          />
        )}
      </If>
    </View>
  );
}
