import { mount, signal, Text, View } from "nsh";
import type { AgentToolGroupId, AgentToolsSettings } from "../src/api/settings-and-integrations";
import { AgentToolsSection } from "../src/components/AgentToolsSection";
import { setLocale } from "../src/i18n";
import type { AgentToolsLoadState } from "../src/store/agent-tools";
import { MacButton } from "../src/ui/primitives";

const FIXTURE_SETTINGS: AgentToolsSettings = {
  groups: {
    "read-settings": true,
    "switch-runtime": true,
    "workspace-ops": true,
    "confirm-actions": false,
  },
  policySummary: {
    groupCounts: {
      "read-settings": 14,
      "switch-runtime": 6,
      "workspace-ops": 11,
      "confirm-actions": 5,
    },
    riskCounts: {
      low: 31,
      confirm: 5,
      forbid: 7,
    },
    blockedOps: [
      "secrets.readRaw",
      "accounts.delete",
      "machines.remove",
      "billing.updatePlan",
      "billing.toggleExtraUsage",
      "auth.signOut",
      "server.reset",
    ],
  },
};

setLocale("en-US");

const mode = signal<"ready" | "loading" | "error">("ready");
const locale = signal<"en-US" | "zh-CN">("en-US");
const settings = signal<AgentToolsSettings>(FIXTURE_SETTINGS);
const pending = signal<ReadonlySet<AgentToolGroupId>>(new Set());
const lastEvent = signal("Ready · https://mac-mini.tail-demo.example.com");

function currentState(): AgentToolsLoadState {
  if (mode() === "loading") return { status: "loading" };
  if (mode() === "error") return { status: "error", message: "Upstream agent-tools policy service timed out" };
  return { status: "ready", settings: settings() };
}

async function handleToggle(group: AgentToolGroupId, enabled: boolean): Promise<string | null> {
  const nextPending = new Set(pending());
  nextPending.add(group);
  pending.set(nextPending);
  const current = settings();
  settings.set({
    ...current,
    groups: { ...current.groups, [group]: enabled },
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  const done = new Set(pending());
  done.delete(group);
  pending.set(done);
  lastEvent.set(`PATCH ${group}=${enabled ? "on" : "off"} (200 OK)`);
  return null;
}

mount(() => (
  <View testID="agent-tools-harness" class="flex-1 bg-background px-8 pt-10 pb-8 gap-5">
    <View class="flex-row items-center justify-between gap-3">
      <View class="flex-row items-center gap-2">
        <MacButton testID="harness-mode-ready" label="Ready" variant={mode() === "ready" ? "primary" : "default"} onPress={() => mode.set("ready")} />
        <MacButton testID="harness-mode-loading" label="Loading" variant={mode() === "loading" ? "primary" : "default"} onPress={() => mode.set("loading")} />
        <MacButton testID="harness-mode-error" label="Error" variant={mode() === "error" ? "primary" : "default"} onPress={() => mode.set("error")} />
        <MacButton
          testID="harness-toggle-confirm"
          label={settings().groups["confirm-actions"] ? "Disable Confirm" : "Enable Confirm"}
          onPress={() => {
            mode.set("ready");
            void handleToggle("confirm-actions", !settings().groups["confirm-actions"]);
          }}
        />
        <MacButton
          testID="harness-toggle-locale"
          label={locale() === "en-US" ? "中文" : "English"}
          onPress={() => {
            const next = locale() === "en-US" ? "zh-CN" : "en-US";
            setLocale(next);
            locale.set(next);
          }}
        />
      </View>
      <Text testID="harness-event-log" class="text-[12px] text-muted-foreground">
        {lastEvent()}
      </Text>
    </View>

    <View class="max-w-[780px] w-full">
      <Each of={[locale()]} key={(l) => l}>
        {() => (
          <AgentToolsSection
            state={currentState}
            pendingGroups={() => pending()}
            onToggle={handleToggle}
            onRetry={() => {
              mode.set("ready");
              lastEvent.set("Retry GET /settings/agent-tools (200 OK)");
            }}
          />
        )}
      </Each>
    </View>
  </View>
));
