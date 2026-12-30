import { signal, Text, View } from "nsh";
import { t } from "../../i18n";
import { openCairnDocs } from "../../lib/docs-links";
import { traceLocale } from "../../store/app-store";
import { CopyButton } from "../../ui/copy-button";
import { SegmentedControl, SettingsIconBadge } from "../../ui/primitives";
import { FormSheet, SheetButton, SheetCard } from "../../ui/settings-parts";

export type RemoteAccessTab = "tailscale" | "nat-vps" | "ssh" | "cloudflare";

export const TAILSCALE_QUICK_CMD = "tailscale up";
export const NAT_VPS_RELAY_CMD =
  "./infra/nat-relay/install-nat-relay.sh --host <vps-ip> --bind-port 20000 --public-port 20001";
export const NAT_VPS_FRPC_WIN_CMD =
  '.\\infra\\nat-relay\\connect-home-windows.ps1 -ServerHost <vps-ip> -BindPort 20000 -PublicPort 20001 -TokenPath "$env:USERPROFILE\\.cairn\\frp\\frps-token.txt" -InstallTask';
export const SSH_REVERSE_TUNNEL_CMD =
  "ssh -N -o ServerAliveInterval=30 -R 0.0.0.0:20001:127.0.0.1:8787 -p <ssh-port> user@<vps-ip>";
export const RELAY_DEPLOY_CMD = "cd infra/workers/relay-worker && npx wrangler deploy";

export const REMOTE_ACCESS_DOC_PATHS = [
  "docs/deploy/nat-vps-relay.md",
  "docs/remote-access-tunnels.md",
] as const;

export function buildRemoteAccessAiPrompt(tab: RemoteAccessTab = "tailscale"): string {
  const docs =
    tab === "nat-vps" || tab === "ssh"
      ? REMOTE_ACCESS_DOC_PATHS[0]
      : REMOTE_ACCESS_DOC_PATHS[1];

  const header = (method: string) => [
    t("settings.remote.aiPromptTitle"),
    "",
    t("settings.remote.aiPromptTabIntro", { method }),
    "",
  ];

  const footer = [
    "",
    t("settings.remote.aiPromptDocs", { docs }),
    t("settings.remote.aiPromptSecurity"),
  ];

  switch (tab) {
    case "tailscale":
      return [
        ...header(t("settings.remote.pathTailscaleTitle")),
        TAILSCALE_QUICK_CMD,
        t("settings.remote.aiPromptTailscaleNote"),
        ...footer,
      ].join("\n");
    case "nat-vps":
      return [
        ...header(t("settings.remote.pathNatVpsTitle")),
        t("settings.remote.pathNatVpsHint"),
        "",
        `${t("settings.remote.natVpsStep1Label")}:`,
        NAT_VPS_RELAY_CMD,
        "",
        `${t("settings.remote.natVpsStep2Label")}:`,
        NAT_VPS_FRPC_WIN_CMD,
        ...footer,
      ].join("\n");
    case "ssh":
      return [
        ...header(t("settings.remote.pathSshTitle")),
        SSH_REVERSE_TUNNEL_CMD,
        t("settings.remote.pathSshNote"),
        ...footer,
      ].join("\n");
    case "cloudflare":
      return [
        ...header(t("settings.remote.pathCfRelayTitle")),
        RELAY_DEPLOY_CMD,
        t("settings.remote.pathCfRelayHint"),
        ...footer,
      ].join("\n");
  }
}

const NAT_VPS_RELAY_DISPLAY = [
  "./infra/nat-relay/install-nat-relay.sh \\",
  "  --host <vps-ip> --bind-port 20000 --public-port 20001",
].join("\n");
const NAT_VPS_FRPC_WIN_DISPLAY = [
  ".\\infra\\nat-relay\\connect-home-windows.ps1 -ServerHost <vps-ip> `",
  "  -BindPort 20000 -PublicPort 20001 `",
  '  -TokenPath "$env:USERPROFILE\\.cairn\\frp\\frps-token.txt" -InstallTask',
].join("\n");
const SSH_REVERSE_TUNNEL_DISPLAY = [
  "ssh -N -o ServerAliveInterval=30 \\",
  "  -R 0.0.0.0:20001:127.0.0.1:8787 -p <ssh-port> user@<vps-ip>",
].join("\n");

interface CommandBlockProps {
  label?: string;
  command: string;
  display?: string;
  copyTestID: string;
}

function CommandBlock(props: CommandBlockProps) {
  return (
    <View class="gap-1.5">
      <If when={props.label}>
        {(label) => <Text class="text-[12px] font-medium text-foreground">{label()}</Text>}
      </If>
      <View
        class="flex-row items-center gap-2 rounded-[8px] bg-foreground/[0.045] px-3 py-2"
        style={{ borderCurve: "continuous" }}
      >
        <Text
          class="min-w-0 flex-1 font-mono text-[11px] leading-[17px] text-foreground"
          style={{ userSelect: "text" }}
        >
          {props.display ?? props.command}
        </Text>
        <CopyButton
          testID={props.copyTestID}
          text={() => props.command}
          label={t("settings.remote.relayCopyCmd")}
          copiedLabel={t("settings.remote.relayCopiedCmd")}
        />
      </View>
    </View>
  );
}

interface PathPanelProps {
  title: string;
  hint: string;
  note: string;
  commands: readonly CommandBlockProps[];
}

function PathPanel(props: PathPanelProps) {
  return (
    <SheetCard>
      <View class="gap-3 py-3.5">
        <View class="gap-0.5">
          <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
          <Text class="text-[12px] leading-[17px] text-muted-foreground">{props.hint}</Text>
        </View>
        <View class="gap-2.5">
          <Each of={props.commands} key={(cmd) => cmd.copyTestID}>
            {(cmd) => (
              <CommandBlock
                label={cmd().label}
                command={cmd().command}
                display={cmd().display}
                copyTestID={cmd().copyTestID}
              />
            )}
          </Each>
        </View>
        <Text class="text-[12px] leading-[17px] text-muted-foreground">{props.note}</Text>
      </View>
    </SheetCard>
  );
}

function panelForTab(tab: RemoteAccessTab): PathPanelProps {
  switch (tab) {
    case "tailscale":
      return {
        title: t("settings.remote.pathTailscaleTitle"),
        hint: t("settings.remote.pathTailscaleHint"),
        note: t("settings.remote.pathTailscaleNote"),
        commands: [
          {
            command: TAILSCALE_QUICK_CMD,
            copyTestID: "copy-tailscale-cmd",
          },
        ],
      };
    case "nat-vps":
      return {
        title: t("settings.remote.pathNatVpsTitle"),
        hint: t("settings.remote.pathNatVpsHint"),
        note: t("settings.remote.pathNatVpsNote"),
        commands: [
          {
            label: t("settings.remote.natVpsStep1Label"),
            command: NAT_VPS_RELAY_CMD,
            display: NAT_VPS_RELAY_DISPLAY,
            copyTestID: "copy-nat-vps-cmd",
          },
          {
            label: t("settings.remote.natVpsStep2Label"),
            command: NAT_VPS_FRPC_WIN_CMD,
            display: NAT_VPS_FRPC_WIN_DISPLAY,
            copyTestID: "copy-nat-vps-win-cmd",
          },
        ],
      };
    case "ssh":
      return {
        title: t("settings.remote.pathSshTitle"),
        hint: t("settings.remote.pathSshHint"),
        note: t("settings.remote.pathSshNote"),
        commands: [
          {
            command: SSH_REVERSE_TUNNEL_CMD,
            display: SSH_REVERSE_TUNNEL_DISPLAY,
            copyTestID: "copy-ssh-tunnel-cmd",
          },
        ],
      };
    case "cloudflare":
      return {
        title: t("settings.remote.pathCfRelayTitle"),
        hint: t("settings.remote.pathCfRelayHint"),
        note: t("settings.remote.pathCfRelayNote"),
        commands: [
          {
            command: RELAY_DEPLOY_CMD,
            copyTestID: "copy-relay-deploy-cmd",
          },
        ],
      };
  }
}

export function RemoteAccessGuideSheet(props: { open: boolean; onClose: () => void }) {
  const tab = signal<RemoteAccessTab>("tailscale");
  const close = () => {
    tab.set("tailscale");
    props.onClose();
  };
  const tabs = () =>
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
      width={660}
      closeOnBackdropPress
      onClose={close}
      actions={
        <>
          <CopyButton
            testID="copy-remote-access-ai-prompt"
            showLabel
            text={() => buildRemoteAccessAiPrompt(tab())}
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
            onPress={close}
          />
        </>
      }
    >
      <View class="gap-3.5">
        <Text class="text-[13px] leading-[19px] text-muted-foreground">
          {t("settings.remote.guideIntro")}
        </Text>
        <SegmentedControl
          testIDPrefix="remote-access-tab"
          value={tab()}
          fullWidth
          options={tabs()}
          onChange={(id) => tab.set(id as RemoteAccessTab)}
        />
        <PathPanel {...panelForTab(tab())} />
      </View>
    </FormSheet>
  );
}
