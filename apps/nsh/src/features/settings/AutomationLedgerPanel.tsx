import { Clipboard, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import {
  type AutomationLedgerItem,
  buildWebhookCurlSnippet,
  normalizeActivityItems,
} from "../../lib/automation-ledger";
import {
  automationActivity,
  automationActivityError,
  automationActivityStatus,
  lastWebhookReceipt,
  loadAutomationActivity,
  runAutomation,
  showToast,
  testWebhookAutomation,
} from "../../store/app-store";
import { EmptyLine, LoadErrorState } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { MacButton, SettingsGroup, StatusDot } from "../../ui/primitives";
import { SectionHeader, SheetCard } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";

function toneOf(item: AutomationLedgerItem): "running" | "error" | "done" | "waiting" {
  if (item.tone === "error") return "error";
  if (item.tone === "running") return "running";
  if (item.tone === "skipped") return "waiting";
  return "done";
}

function LedgerRow(props: { item: AutomationLedgerItem }) {
  const expanded = signal(false);
  const it = () => props.item;
  const hasDetails = () => Boolean(it().error || it().payloadSummary);

  return (
    <View
      testID={`ledger-row-${it().id}`}
      class="border-b-[0.5px] border-hairline px-3 py-2.5 last:border-b-0 gap-1.5"
    >
      <View class="flex-row items-center gap-2.5">
        <StatusDot tone={toneOf(it())} size={7} />
        <Button
          testID={`ledger-toggle-${it().id}`}
          onPress={() => {
            if (hasDetails()) expanded.update((v) => !v);
          }}
          class="flex-1 min-w-0 gap-0.5"
        >
          <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
            {it().title}
          </Text>
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {it().error ? `${it().status} · ${it().error}` : it().status}
          </Text>
        </Button>
        <If when={Boolean(it().retryScheduleId)}>
          <MacButton
            testID={`ledger-retry-${it().id}`}
            label={t("automations.ledgerRetry")}
            onPress={() => {
              const sid = it().retryScheduleId;
              if (sid) void runAutomation(sid);
            }}
          />
        </If>
      </View>
      <If when={expanded() && hasDetails()}>
        <View
          testID={`ledger-detail-${it().id}`}
          class="ml-4 rounded-[8px] border-[0.5px] border-hairline bg-foreground/[0.03] px-2.5 py-2 gap-1"
        >
          <If when={Boolean(it().error)}>
            <Text class="font-mono text-[11px] text-status-error">{it().error}</Text>
          </If>
          <If when={Boolean(it().payloadSummary)}>
            <Text class="font-mono text-[11px] text-muted-foreground">{it().payloadSummary}</Text>
          </If>
        </View>
      </If>
    </View>
  );
}

export function AutomationLedgerPanel() {
  const items = () => normalizeActivityItems(automationActivity());

  return (
    <View testID="automations-ledger-panel" class="gap-3">
      <SectionHeader
        title={t("automations.ledgerHeading")}
        action={{
          label: t("automations.ledgerRefresh"),
          testID: "automations-ledger-refresh",
          onPress: () => void loadAutomationActivity(),
        }}
      />
      <If when={automationActivityStatus() === "loading"}>
        <SkeletonRows label={t("automations.loading")} />
      </If>
      <If when={automationActivityStatus() === "error"}>
        <LoadErrorState
          testID="automations-ledger-error"
          message={t("automations.loadError")}
          detail={automationActivityError() ?? undefined}
          onRetry={() => void loadAutomationActivity()}
        />
      </If>
      <If when={automationActivityStatus() !== "loading" && automationActivityStatus() !== "error"}>
        <If when={items().length === 0}>
          <SettingsGroup>
            <EmptyLine testID="automations-ledger-empty" text={t("automations.ledgerEmpty")} class="px-3 py-5" />
          </SettingsGroup>
        </If>
        <If when={items().length > 0}>
          <SettingsGroup>
            <Each of={items()} key={(it) => it.id}>
              {(it) => <LedgerRow item={it()} />}
            </Each>
          </SettingsGroup>
        </If>
      </If>
    </View>
  );
}

export function WebhookEditorBlock(props: { webhookUrl: string | null }) {
  const testing = signal(false);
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
              disabled={testing()}
              onPress={async () => {
                const u = url();
                if (!u || testing()) return;
                testing.set(true);
                try {
                  await testWebhookAutomation(u);
                } finally {
                  testing.set(false);
                }
              }}
              class={`h-7 flex-row items-center gap-1.5 rounded-[7px] px-2.5 ${FILL.idle}`}
            >
              <Icon name="play" size={12} tone="fg" />
              <Text class="text-[12px] text-foreground">{t("automations.webhookTest")}</Text>
            </Button>
          </View>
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
        <Text class="text-[11px] text-muted-foreground">{t("automations.webhookHmacHint")}</Text>
      </View>
    </SheetCard>
  );
}
