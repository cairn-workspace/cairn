import { Clipboard, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { buildWebhookCurlSnippet } from "../../lib/automation-runs";
import { lastWebhookReceipt, showToast, testWebhookAutomation } from "../../store/app-store";
import { Icon } from "../../ui/icons";
import { MacButton } from "../../ui/primitives";
import { SheetCard } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";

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
      </View>
    </SheetCard>
  );
}
