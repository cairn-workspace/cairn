import { Text, View } from "nsh";
import type { AgentPolicyRisk, AgentToolGroupId, AgentToolsSettings } from "../api/settings-and-integrations";
import { t, type I18nKey } from "../i18n";
import { showToast } from "../lib/toast";
import {
  agentToolsPendingGroups,
  agentToolsState,
  loadAgentTools,
  toggleAgentToolGroup,
  type AgentToolsLoadState,
} from "../store/agent-tools";
import { InlineError } from "../ui/feedback";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { SettingsGroup, SettingsRow, Tag } from "../ui/primitives";
import { ToggleSwitch } from "../ui/settings-parts";
import { TABULAR_STYLE } from "../ui/typography-tokens";

export interface AgentToolGroupMeta {
  id: AgentToolGroupId;
  labelKey: I18nKey;
  descKey: I18nKey;
  risk: Extract<AgentPolicyRisk, "low" | "confirm">;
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

export interface AgentSafetyCategoryMeta {
  id: "secrets" | "account-deletion" | "billing";
  labelKey: I18nKey;
  descKey: I18nKey;
}

export const AGENT_SAFETY_CATEGORIES: readonly AgentSafetyCategoryMeta[] = [
  {
    id: "secrets",
    labelKey: "settings.agentTools.safety.secrets.label",
    descKey: "settings.agentTools.safety.secrets.desc",
  },
  {
    id: "account-deletion",
    labelKey: "settings.agentTools.safety.accountDeletion.label",
    descKey: "settings.agentTools.safety.accountDeletion.desc",
  },
  {
    id: "billing",
    labelKey: "settings.agentTools.safety.billing.label",
    descKey: "settings.agentTools.safety.billing.desc",
  },
];

function riskLabel(risk: AgentPolicyRisk): string {
  if (risk === "confirm") return t("settings.agentTools.risk.confirm");
  if (risk === "forbid") return t("settings.agentTools.risk.forbid");
  return t("settings.agentTools.risk.low");
}

function ReadyBody(props: {
  settings: AgentToolsSettings;
  pending: ReadonlySet<AgentToolGroupId>;
  onToggle: (group: AgentToolGroupId, enabled: boolean) => void;
}) {
  const enabledCount = () =>
    AGENT_TOOL_GROUPS.filter((g) => Boolean(props.settings.groups[g.id])).length;
  const forbidCount = () =>
    Math.max(
      props.settings.policySummary.riskCounts.forbid ?? 0,
      props.settings.policySummary.blockedOps.length,
    );

  return (
    <View testID="agent-tools-ready" class="gap-4">
      <SettingsGroup
        title={t("settings.agentTools.groupsTitle")}
        note={t("settings.agentTools.enabledCount", {
          enabled: enabledCount(),
          total: AGENT_TOOL_GROUPS.length,
        })}
      >
        <Each of={AGENT_TOOL_GROUPS} key={(item) => item.id}>
          {(item) => {
            const count = () => props.settings.policySummary.groupCounts[item().id] ?? 0;
            const checked = () => Boolean(props.settings.groups[item().id]);
            const busy = () => props.pending.has(item().id);
            return (
              <SettingsRow
                label={t(item().labelKey)}
                description={t(item().descKey)}
              >
                <View class="flex-row items-center gap-2.5">
                  <If when={count() > 0}>
                    <Text
                      testID={`agent-tools-count-${item().id}`}
                      class="text-[11px] text-muted-foreground"
                      style={TABULAR_STYLE}
                    >
                      {t("settings.agentTools.opsCount", { count: count() })}
                    </Text>
                  </If>
                  <Tag
                    testID={`agent-tools-risk-${item().id}`}
                    label={riskLabel(item().risk)}
                  />
                  <ToggleSwitch
                    testID={`agent-tools-toggle-${item().id}`}
                    accessibilityLabel={t(item().labelKey)}
                    checked={checked()}
                    disabled={busy()}
                    onChange={(next) => props.onToggle(item().id, next)}
                  />
                </View>
              </SettingsRow>
            );
          }}
        </Each>
      </SettingsGroup>

      <View testID="agent-tools-safety-block" class="gap-1.5">
        <SettingsGroup
          title={t("settings.agentTools.safetyTitle")}
          note={forbidCount() > 0 ? t("settings.agentTools.safetyNote", { count: forbidCount() }) : undefined}
        >
          <Each of={AGENT_SAFETY_CATEGORIES} key={(cat) => cat.id}>
            {(cat) => (
              <SettingsRow
                label={t(cat().labelKey)}
                description={t(cat().descKey)}
                iconBadge={
                  <View class="h-6 w-6 shrink-0 items-center justify-center rounded-[7px] bg-foreground/[0.06]">
                    <Icon name="lock" size={12} tone="muted" />
                  </View>
                }
              >
                <Tag
                  testID={`agent-tools-safety-tag-${cat().id}`}
                  label={riskLabel("forbid")}
                />
              </SettingsRow>
            )}
          </Each>
        </SettingsGroup>
        <If when={forbidCount() > 0}>
          <Text
            testID="agent-tools-safety-footer"
            class="px-3.5 text-[12px] leading-[17px] text-muted-foreground"
            style={TABULAR_STYLE}
          >
            {t("settings.agentTools.safetyFooter", { count: forbidCount() })}
          </Text>
        </If>
      </View>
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
          <SettingsGroup title={t("settings.agentTools.safetyTitle")}>
            <SkeletonRows inGroup count={3} icon={false} label={t("settings.agentTools.loading")} />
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
