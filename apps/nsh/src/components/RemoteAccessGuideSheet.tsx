import { Text, View } from "nsh";
import { t } from "../i18n";
import { openCairnDocs } from "../lib/docs-links";
import { traceLocale } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { SettingsIconBadge } from "../ui/primitives";
import { FormSheet, SheetButton, SheetCard, SheetHeading } from "../ui/settings-parts";

export const TAILSCALE_QUICK_CMD = "tailscale up";
export const NAT_VPS_RELAY_CMD =
  "./infra/nat-relay/install-nat-relay.sh --host <vps-ip> --bind-port 20000 --public-port 20001";
export const SSH_REVERSE_TUNNEL_CMD =
  "ssh -N -o ServerAliveInterval=30 -R 0.0.0.0:20001:127.0.0.1:8787 -p <ssh-port> user@<vps-ip>";
export const RELAY_DEPLOY_CMD = "cd infra/workers/relay-worker && npx wrangler deploy";

export const REMOTE_ACCESS_DOC_PATHS = [
  "docs/deploy/nat-vps-relay.md",
  "docs/remote-access-tunnels.md",
] as const;

export function buildRemoteAccessAiPrompt(): string {
  return [
    t("settings.remote.aiPromptTitle"),
    "",
    t("settings.remote.aiPromptIntro"),
    "",
    `1. ${t("settings.remote.pathTailscaleTitle")}`,
    `   ${TAILSCALE_QUICK_CMD}`,
    `   ${t("settings.remote.aiPromptTailscaleNote")}`,
    "",
    `2. ${t("settings.remote.pathNatVpsTitle")}`,
    `   ${NAT_VPS_RELAY_CMD}`,
    `   ${t("settings.remote.pathNatVpsHint")}`,
    "",
    `3. ${t("settings.remote.pathSshTitle")}`,
    `   ${SSH_REVERSE_TUNNEL_CMD}`,
    `   ${t("settings.remote.pathSshHint")}`,
    "",
    `4. ${t("settings.remote.pathCfRelayTitle")}`,
    `   ${RELAY_DEPLOY_CMD}`,
    `   ${t("settings.remote.pathCfRelayHint")}`,
    "",
    t("settings.remote.aiPromptDocs", {
      docs: REMOTE_ACCESS_DOC_PATHS.join(", "),
    }),
    t("settings.remote.aiPromptSecurity"),
  ].join("\n");
}

interface AccessPathRowProps {
  title: string;
  hint: string;
  command: string;
  copyTestID: string;
  copyLabel: string;
  copiedLabel: string;
}

function AccessPathRow(props: AccessPathRowProps) {
  return (
    <View class="gap-1.5 border-b-[0.5px] border-hairline py-2.5 last:border-b-0">
      <View class="gap-0.5">
        <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
        <Text class="text-[12px] text-muted-foreground">{props.hint}</Text>
      </View>
      <View class="flex-row items-center gap-2">
        <Text
          class="min-w-0 flex-1 font-mono text-[12px] text-foreground"
          style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
        >
          {props.command}
        </Text>
        <CopyButton
          testID={props.copyTestID}
          text={() => props.command}
          label={props.copyLabel}
          copiedLabel={props.copiedLabel}
        />
      </View>
    </View>
  );
}

export function RemoteAccessGuideSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <FormSheet
      testID="relay-guide-sheet"
      open={props.open}
      icon={<SettingsIconBadge icon="globe" size={24} />}
      title={t("settings.remote.guideTitle")}
      named
      width={568}
      closeOnBackdropPress
      onClose={props.onClose}
      actions={
        <>
          <CopyButton
            testID="copy-remote-access-ai-prompt"
            showLabel
            text={buildRemoteAccessAiPrompt}
            label={t("settings.remote.copyForAi")}
            copiedLabel={t("settings.remote.copiedForAi")}
          />
          <SheetButton
            testID="open-relay-docs-btn"
            label={t("settings.remote.relayDocsBtn")}
            onPress={() => void openCairnDocs(traceLocale())}
          />
          <SheetButton
            testID="relay-guide-sheet-close"
            label={t("settings.remote.relayCloseBtn")}
            onPress={props.onClose}
          />
        </>
      }
    >
      <Text class="pb-1 text-[13px] leading-[19px] text-muted-foreground">
        {t("settings.remote.guideIntro")}
      </Text>
      <SheetHeading label={t("settings.remote.guideRecommendedHeading")} />
      <SheetCard>
        <AccessPathRow
          title={t("settings.remote.pathTailscaleTitle")}
          hint={t("settings.remote.pathTailscaleHint")}
          command={TAILSCALE_QUICK_CMD}
          copyTestID="copy-tailscale-cmd"
          copyLabel={t("settings.remote.relayCopyCmd")}
          copiedLabel={t("settings.remote.relayCopiedCmd")}
        />
      </SheetCard>
      <SheetHeading label={t("settings.remote.guideRelayHeading")} />
      <SheetCard>
        <AccessPathRow
          title={t("settings.remote.pathNatVpsTitle")}
          hint={t("settings.remote.pathNatVpsHint")}
          command={NAT_VPS_RELAY_CMD}
          copyTestID="copy-nat-vps-cmd"
          copyLabel={t("settings.remote.relayCopyCmd")}
          copiedLabel={t("settings.remote.relayCopiedCmd")}
        />
        <AccessPathRow
          title={t("settings.remote.pathSshTitle")}
          hint={t("settings.remote.pathSshHint")}
          command={SSH_REVERSE_TUNNEL_CMD}
          copyTestID="copy-ssh-tunnel-cmd"
          copyLabel={t("settings.remote.relayCopyCmd")}
          copiedLabel={t("settings.remote.relayCopiedCmd")}
        />
        <AccessPathRow
          title={t("settings.remote.pathCfRelayTitle")}
          hint={t("settings.remote.pathCfRelayHint")}
          command={RELAY_DEPLOY_CMD}
          copyTestID="copy-relay-deploy-cmd"
          copyLabel={t("settings.remote.relayCopyCmd")}
          copiedLabel={t("settings.remote.relayCopiedCmd")}
        />
      </SheetCard>
    </FormSheet>
  );
}
