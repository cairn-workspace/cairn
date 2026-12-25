import { t } from "../i18n";
import { openCairnDocs } from "../lib/docs-links";
import { traceLocale } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { MacButton, SettingsIconBadge } from "../ui/primitives";
import { FormSheet, SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";

const RELAY_DEPLOY_CMD = "cd infra/workers/relay-worker && npx wrangler deploy";

export function RelayGuideSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <FormSheet
      testID="relay-guide-sheet"
      open={props.open}
      icon={<SettingsIconBadge icon="globe" size={24} />}
      title={t("settings.remote.relayGroup")}
      named
      width={520}
      closeOnBackdropPress
      onClose={props.onClose}
      actions={<SheetButton testID="relay-guide-sheet-close" label={t("settings.remote.relayCloseBtn")} onPress={props.onClose} />}
    >
      <SheetCard>
        <SheetRow label={RELAY_DEPLOY_CMD}>
          <CopyButton
            testID="copy-relay-deploy-cmd"
            text={() => RELAY_DEPLOY_CMD}
            label={t("settings.remote.relayCopyCmd")}
            copiedLabel={t("settings.remote.relayCopiedCmd")}
          />
        </SheetRow>
        <SheetRow label={t("settings.remote.relayGuideTitle")} hint={t("settings.remote.relayGuideDesc")}>
          <MacButton testID="open-relay-docs-btn" label={t("settings.remote.relayDocsBtn")} onPress={() => void openCairnDocs(traceLocale())} />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}
