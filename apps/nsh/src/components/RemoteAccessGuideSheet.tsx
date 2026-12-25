import { Each, If, Scroll, signal, Text, View } from "nsh";
import { t } from "../i18n";
import { openCairnDocs } from "../lib/docs-links";
import { traceLocale } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { SegmentedControl } from "../ui/option-row";
import { SettingsIconBadge } from "../ui/primitives";
import { FormSheet, SheetButton, SheetCard } from "../ui/settings-parts";

export type RemoteAccessMethodId = "tailscale" | "nat-vps" | "ssh" | "cloudflare";

export const TAILSCALE_QUICK_CMD = "tailscale up";
export const NAT_VPS_RELAY_CMD =
  "./infra/nat-relay/install-nat-relay.sh --host <vps-ip> --bind-port 20000 --public-port 20001";
export const NAT_VPS_WINDOWS_CMD =
  '.\\infra\\nat-relay\\connect-home-windows.ps1 -ServerHost "<vps-ip>" -BindPort 20000 -PublicPort 20001 -TokenPath "$env:USERPROFILE\\.cairn\\frp\\frps-token.txt" -InstallTask';
export const SSH_REVERSE_TUNNEL_CMD =
  "ssh -N -o ServerAliveInterval=30 -R 0.0.0.0:20001:127.0.0.1:8787 -p <ssh-port> user@<vps-ip>";
export const RELAY_DEPLOY_CMD = "cd infra/workers/relay-worker && npx wrangler deploy";

interface MethodCommandSpec {
  stepLabel?: string;
  command: string;
  copyTestID: string;
}

interface MethodSpec {
  id: RemoteAccessMethodId;
  title: string;
  description: string;
  commands: readonly MethodCommandSpec[];
  note: string;
  docPath: string;
}

function methodSpec(id: RemoteAccessMethodId): MethodSpec {
  switch (id) {
    case "tailscale":
      return {
        id,
        title: t("settings.remote.pathTailscaleTitle"),
        description: t("settings.remote.pathTailscaleHint"),
        commands: [{ command: TAILSCALE_QUICK_CMD, copyTestID: "copy-tailscale-cmd" }],
        note: t("settings.remote.noteTailscale"),
        docPath: "docs/remote-access-tunnels.md",
      };
    case "nat-vps":
      return {
        id,
        title: t("settings.remote.pathNatVpsTitle"),
        description: t("settings.remote.pathNatVpsHint"),
        commands: [
          {
            stepLabel: t("settings.remote.natVpsStep1"),
            command: NAT_VPS_RELAY_CMD,
            copyTestID: "copy-nat-vps-cmd",
          },
          {
            stepLabel: t("settings.remote.natVpsStep2"),
            command: NAT_VPS_WINDOWS_CMD,
            copyTestID: "copy-nat-vps-win-cmd",
          },
        ],
        note: t("settings.remote.noteNatVps"),
        docPath: "docs/deploy/nat-vps-relay.md",
      };
    case "ssh":
      return {
        id,
        title: t("settings.remote.pathSshTitle"),
        description: t("settings.remote.pathSshHint"),
        commands: [{ command: SSH_REVERSE_TUNNEL_CMD, copyTestID: "copy-ssh-tunnel-cmd" }],
        note: t("settings.remote.noteSsh"),
        docPath: "docs/remote-access-tunnels.md",
      };
    case "cloudflare":
      return {
        id,
        title: t("settings.remote.pathCfRelayTitle"),
        description: t("settings.remote.pathCfRelayHint"),
        commands: [{ command: RELAY_DEPLOY_CMD, copyTestID: "copy-relay-deploy-cmd" }],
        note: t("settings.remote.noteCloudflare"),
        docPath: "docs/remote-access-tunnels.md",
      };
  }
}

export function buildRemoteAccessAiPrompt(method: RemoteAccessMethodId = "tailscale"): string {
  const spec = methodSpec(method);
  const cmdLines = spec.commands.flatMap((entry) =>
    entry.stepLabel ? [`- ${entry.stepLabel}:`, `  ${entry.command}`] : [`  ${entry.command}`],
  );
  return [
    t("settings.remote.aiPromptTitle"),
    "",
    t("settings.remote.aiPromptFocusedIntro", { method: spec.title }),
    spec.description,
    "",
    ...cmdLines,
    "",
    t("settings.remote.aiPromptDocs", { docs: spec.docPath }),
    t("settings.remote.aiPromptSecurity"),
  ].join("\n");
}

function CommandRow(props: {
  stepLabel?: string;
  command: string;
  copyTestID: string;
  copyLabel: string;
  copiedLabel: string;
}) {
  return (
    <View class="gap-1">
      <If when={props.stepLabel}>
        {(label) => <Text class="text-[11.5px] font-medium text-muted-foreground">{label()}</Text>}
      </If>
      <View class="flex-row items-center gap-2 rounded-md border-[0.5px] border-hairline bg-surface-raised/60 px-2.5 py-1.5">
        <Scroll horizontal class="min-w-0 flex-1" contentClass="items-center">
          <Text
            class="font-mono text-[11.5px] leading-[16px] text-foreground"
            numberOfLines={1}
            style={{ userSelect: "text" }}
          >
            {props.command}
          </Text>
        </Scroll>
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
  const activeMethod = signal<RemoteAccessMethodId>("tailscale");
  const current = () => methodSpec(activeMethod());
  const tabOptions = () =>
    [
      { id: "tailscale", label: t("settings.remote.tabTailscale") },
      { id: "nat-vps", label: t("settings.remote.tabNatVps") },
      { id: "ssh", label: t("settings.remote.tabSsh") },
      { id: "cloudflare", label: t("settings.remote.tabCloudflare") },
    ] as const;

  return (
    <FormSheet
      testID="relay-guide-sheet"
      open={props.open}
      icon={<SettingsIconBadge icon="globe" size={24} />}
      title={t("settings.remote.guideTitle")}
      named
      width={600}
      closeOnBackdropPress
      onClose={props.onClose}
      actions={
        <>
          <CopyButton
            testID="copy-remote-access-ai-prompt"
            showLabel
            text={() => buildRemoteAccessAiPrompt(activeMethod())}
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
      <SegmentedControl
        fullWidth
        testIDPrefix="remote-access-tab"
        value={activeMethod()}
        options={tabOptions()}
        onChange={(id) => activeMethod.set(id as RemoteAccessMethodId)}
      />
      <SheetCard>
        <View class="gap-2.5 py-2.5">
          <View class="gap-0.5">
            <Text class="text-[13px] font-medium text-foreground">{current().title}</Text>
            <Text class="text-[12px] leading-[17px] text-muted-foreground">
              {current().description}
            </Text>
          </View>
          <Each of={() => current().commands} key={(cmd) => cmd.copyTestID}>
            {(cmd) => (
              <CommandRow
                stepLabel={cmd().stepLabel}
                command={cmd().command}
                copyTestID={cmd().copyTestID}
                copyLabel={t("settings.remote.relayCopyCmd")}
                copiedLabel={t("settings.remote.relayCopiedCmd")}
              />
            )}
          </Each>
          <Text class="text-[11.5px] leading-[16px] text-muted-foreground">{current().note}</Text>
        </View>
      </SheetCard>
    </FormSheet>
  );
}
