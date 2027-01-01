import { effect, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import {
  fetchLanHosts,
  fetchTailnetPeers,
  type HostContent,
  type MoveHostBootstrapTransport,
} from "../../api/auth-and-machines";
import { discoverLanHosts } from "../../api/this-computer";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import {
  bootstrapData,
  connectionError,
  hostConfig,
  leaveOccupiedServer,
  moveToServer,
  occupiedServer,
  pairingBusy,
  replaceOccupiedServer,
  savedHosts,
  selfMachineId,
  type SignIn,
  signInTo,
  useOccupiedServer,
} from "../../store/app-store";
import { InlineErrorSlot } from "../../ui/feedback";
import { FoldChevron } from "../../ui/fold-chevron";
import { Icon } from "../../ui/icons";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { SHEET_INPUT } from "../../ui/fields";
import { MacButton, SegmentedControl } from "../../ui/primitives";
import { Button } from "nsh/base";
import { FormSheet, SheetButton, SheetCard, SheetChoice, SheetFooter, SheetRow, ToggleSwitch } from "../../ui/settings-parts";
import { buildMoveHostOptions, type CloudMigrationFormError, type CloudMigrationFormState, defaultCloudMigrationFormState } from "./cloud-migration-form";
import { SignInForm } from "../shell/SignInForm";

export type ServerConnectionMode = "move" | "switch";

export interface ServerConnectionPreset {
  targetMachine?: {
    id: string;
    name: string;
    hostname: string | null;
  };
}

interface TargetServerCandidate {
  id: string;
  name: string;
  url: string;
  source: "saved" | "lan" | "runner" | "tailnet";
  machineId?: string;
  sshTarget?: string;
  transport?: MoveHostBootstrapTransport;
}

export const serverConnectionMode = signal<ServerConnectionMode | null>(null);
const serverConnectionPreset = signal<ServerConnectionPreset | null>(null);

export function openServerConnectionSheet(
  mode: ServerConnectionMode,
  preset?: ServerConnectionPreset,
): void {
  connectionError.set(null);
  serverConnectionPreset.set(preset ?? null);
  serverConnectionMode.set(mode);
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function migrationErrorMessage(key: CloudMigrationFormError): string {
  if (key === "missingTarget") return t("settings.server.errMissingTarget");
  if (key === "invalidPort") return t("settings.server.errInvalidPort");
  return t("settings.server.errInvalidEndpoint");
}

function OccupiedServer(props: { content: Partial<HostContent>; onDone: () => void; onCancel: () => void }) {
  const found = () =>
    [
      [props.content.projects, t("settings.occupied.projects")],
      [props.content.tasks, t("settings.occupied.tasks")],
      [props.content.messages, t("settings.occupied.messages")],
    ]
      .filter(([n]) => Number(n) > 0)
      .map(([n, unit]) => `${n} ${unit}`)
      .join("、");
  const keep = signal<"here" | "server">("here");
  const finish = async () => {
    if (await (keep() === "here" ? replaceOccupiedServer() : useOccupiedServer())) props.onDone();
  };
  return (
    <View testID="occupied-server">
      <Text class="pb-4 text-[13px] leading-[19px] text-muted-foreground">
        {found() ? t("settings.occupied.summaryFound", { found: found() }) : t("settings.occupied.summaryGeneric")}
      </Text>
      <SheetCard>
        <SheetChoice
          testID="occupied-replace"
          label={t("settings.occupied.localLabel")}
          hint={t("settings.occupied.localHint")}
          selected={keep() === "here"}
          disabled={pairingBusy()}
          onPress={() => keep.set("here")}
        />
        <SheetChoice
          testID="occupied-use"
          label={t("settings.occupied.serverLabel")}
          hint={t("settings.occupied.serverHint")}
          selected={keep() === "server"}
          disabled={pairingBusy()}
          onPress={() => keep.set("server")}
        />
      </SheetCard>
      <InlineErrorSlot testID="occupied-error" message={connectionError()} class="pt-3" />
      <SheetFooter
        testID="occupied"
        leading={<SheetButton testID="occupied-other" disabled={pairingBusy()} label={t("settings.occupied.switchServer")} onPress={leaveOccupiedServer} />}
        confirm={keep() === "here" ? t("settings.occupied.confirmBackup") : t("settings.occupied.confirmServer")}
        busy={pairingBusy()}
        onConfirm={() => void finish()}
        onCancel={props.onCancel}
      />
    </View>
  );
}

export function ServerConnectionSheet() {
  const pickedUrl = signal("");
  const lanTargets = signal<TargetServerCandidate[]>([]);
  const tailnetTargets = signal<TargetServerCandidate[]>([]);
  const discovering = signal(false);
  const cloudForm = signal<CloudMigrationFormState>(defaultCloudMigrationFormState());
  const cloudFormError = signal<string | null>(null);
  const cloudOptionsOpen = signal(false);
  const moving = () => serverConnectionMode() === "move";
  const patchCloudForm = (patch: Partial<CloudMigrationFormState>) => {
    cloudFormError.set(null);
    cloudForm.update((prev) => ({ ...prev, ...patch }));
  };

  const scanTargets = async () => {
    discovering.set(true);
    try {
      const host = untracked(hostConfig);
      const [fromServer, fromLocal, tailnetRes] = await Promise.all([
        host ? fetchLanHosts(host).catch(() => []) : Promise.resolve([]),
        host?.source === "this-computer" ? discoverLanHosts().catch(() => []) : Promise.resolve([]),
        host && untracked(moving) ? fetchTailnetPeers(host).catch(() => null) : Promise.resolve(null),
      ]);
      const seen = new Set<string>();
      const out: TargetServerCandidate[] = [];
      for (const item of [...fromServer, ...fromLocal]) {
        const clean = normalizeUrl(item.url ?? "");
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push({
          id: item.instanceId || clean,
          name: item.hostName || clean,
          url: clean,
          source: "lan",
        });
      }
      lanTargets.set(out);
      const tailOut: TargetServerCandidate[] = [];
      for (const peer of tailnetRes?.peers ?? []) {
        if (peer.enrolledMachineId !== null || peer.readiness === "offline") continue;
        const displayName = peer.name.trim();
        const cleanHost = (peer.address || peer.name).trim();
        if (!cleanHost) continue;
        tailOut.push({
          id: `tailnet:${peer.id}`,
          name: displayName || cleanHost,
          url: `http://${cleanHost}:8787`,
          source: "tailnet",
          sshTarget: cleanHost,
          transport: "tailscale",
        });
      }
      tailnetTargets.set(tailOut);
    } finally {
      discovering.set(false);
    }
  };

  effect(() => {
    const mode = serverConnectionMode();
    if (!mode) return;
    untracked(() => {
      const preset = serverConnectionPreset();
      const baseForm = defaultCloudMigrationFormState();
      if (mode === "move" && preset?.targetMachine) {
        const host = (preset.targetMachine.hostname || preset.targetMachine.name || "").trim();
        pickedUrl.set(host ? `http://${host}:8787` : "");
        cloudForm.set({
          ...baseForm,
          targetMachineId: preset.targetMachine.id,
          targetRunnerName: preset.targetMachine.name,
          enrollTargetRunner: true,
          sshTarget: host,
        });
      } else {
        pickedUrl.set("");
        cloudForm.set(baseForm);
      }
      cloudFormError.set(null);
      cloudOptionsOpen.set(false);
      void scanTargets();
    });
  });

  const candidates = (): TargetServerCandidate[] => {
    const active = hostConfig();
    const activeUrl = active?.url ? normalizeUrl(active.url) : "";
    const seen = new Set<string>();
    const list: TargetServerCandidate[] = [];
    if (moving()) {
      const selfId = selfMachineId();
      for (const machine of bootstrapData()?.machines ?? []) {
        if (!machine.online || machine.id === selfId || machine.kind === "local") continue;
        const label = deviceName(machine);
        const host = (machine.hostname || label).trim();
        const url = host ? `http://${host}:8787` : "";
        if (!url || seen.has(url)) continue;
        seen.add(url);
        list.push({
          id: `runner:${machine.id}`,
          name: label,
          url,
          source: "runner",
          machineId: machine.id,
          sshTarget: host,
          transport: "tailscale",
        });
      }
    }
    for (const saved of savedHosts()) {
      if (saved.source === "this-computer" || !saved.url) continue;
      const clean = normalizeUrl(saved.url);
      if (!clean || clean === activeUrl || seen.has(clean)) continue;
      seen.add(clean);
      list.push({ id: saved.id, name: saved.name || clean, url: clean, source: "saved" });
    }
    for (const lan of lanTargets()) {
      if (lan.url === activeUrl || seen.has(lan.url)) continue;
      seen.add(lan.url);
      list.push(lan);
    }
    if (moving()) {
      for (const peer of tailnetTargets()) {
        if (peer.url === activeUrl || seen.has(peer.url)) continue;
        seen.add(peer.url);
        list.push(peer);
      }
    }
    return list;
  };

  const sourceLabel = (source: TargetServerCandidate["source"]) => {
    if (source === "runner") return t("settings.server.sourceRunner");
    if (source === "tailnet") return t("settings.server.sourceTailnet");
    if (source === "saved") return t("settings.server.sourceSaved");
    return t("settings.server.sourceLan");
  };

  const pickCandidate = (item: TargetServerCandidate) => {
    pickedUrl.set(item.url);
    if (!moving()) return;
    if (item.source === "runner" && item.machineId) {
      patchCloudForm({
        targetMachineId: item.machineId,
        targetRunnerName: item.name,
        enrollTargetRunner: true,
        ...(item.sshTarget ? { sshTarget: item.sshTarget } : {}),
      });
    } else if (item.source === "tailnet" && item.sshTarget) {
      cloudOptionsOpen.set(true);
      patchCloudForm({
        targetMachineId: null,
        targetRunnerName: item.name,
        autoBootstrap: true,
        transport: item.transport ?? "tailscale",
        sshTarget: item.sshTarget,
      });
    } else {
      patchCloudForm({ targetMachineId: null, targetRunnerName: "" });
    }
  };

  const close = () => {
    leaveOccupiedServer();
    serverConnectionPreset.set(null);
    serverConnectionMode.set(null);
  };

  const submit = async (signIn: SignIn) => {
    if (moving()) {
      const built = buildMoveHostOptions(cloudForm());
      if (!built.ok) {
        cloudFormError.set(migrationErrorMessage(built.errorKey));
        return false;
      }
      cloudFormError.set(null);
      const connected = await moveToServer(signIn, built.options);
      if (connected) serverConnectionMode.set(null);
      return connected;
    }
    const connected = await signInTo(signIn);
    if (connected) serverConnectionMode.set(null);
    return connected;
  };

  const transportOptions = () => [
    { id: "tailscale", label: t("settings.server.transportTailscale") },
    { id: "ssh", label: t("settings.server.transportSsh") },
  ];

  return (
    <FormSheet
      testID="server-sheet"
      open={serverConnectionMode() !== null}
      width={560}
      title={occupiedServer() ? t("settings.server.occupiedTitle") : moving() ? t("settings.server.moveTitle") : t("settings.server.switchTitle")}
      icon={<Icon name="server" size={20} tone="fg" />}
      ownFooter
      onClose={close}
    >
      <If when={occupiedServer()}>
        {(target) => <OccupiedServer content={target().content} onDone={close} onCancel={close} />}
      </If>
      <If when={!occupiedServer()}>
        <Text class="pb-3 text-[13px] leading-[19px] text-muted-foreground">
          {moving() ? t("settings.server.moveDesc") : t("settings.server.switchDesc")}
        </Text>
        <View testID="server-discovery-card" class="pb-3 gap-1.5">
          <View class="flex-row items-center justify-between px-1">
            <Text class="text-[12px] font-medium text-muted-foreground">{t("settings.server.discoveredGroup")}</Text>
            <MacButton
              testID="server-discover-refresh"
              label={t("settings.server.refreshTargets")}
              busy={discovering()}
              onPress={() => void scanTargets()}
            />
          </View>
          <SheetCard>
            <If when={candidates().length === 0}>
              <View class="py-2.5 px-1">
                <Text class="text-[12px] text-muted-foreground">
                  {discovering() ? t("settings.server.discovering") : t("settings.server.noDiscovered")}
                </Text>
              </View>
            </If>
            <Each of={candidates()} key={(c) => c.url}>
              {(item, idx) => (
                <View
                  testID={`server-candidate-${idx()}`}
                  class="min-h-[44px] flex-row items-center gap-2.5 py-2 border-b-[0.5px] border-hairline last:border-b-0"
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                      {item().name}
                    </Text>
                    <Text class="text-[11px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {`${item().url} · ${sourceLabel(item().source)}`}
                    </Text>
                  </View>
                  <MacButton
                    testID={`server-pick-${idx()}`}
                    label={t("settings.server.useTarget")}
                    onPress={() => pickCandidate(item())}
                  />
                </View>
              )}
            </Each>
          </SheetCard>
        </View>
        <If when={moving()}>
          <View testID="cloud-migration-options" class="pb-3 gap-1.5">
            <If when={Boolean(cloudForm().targetMachineId)}>
              <View testID="migration-selected-runner-banner" class="rounded-[10px] border-[0.5px] border-hairline bg-card px-3 py-2">
                <Text class="text-[12px] text-foreground">
                  {t("settings.server.selectedRunnerBanner", { name: cloudForm().targetRunnerName || cloudForm().targetMachineId || "" })}
                </Text>
              </View>
            </If>
            <Text class="px-1 text-[12px] font-medium text-muted-foreground">{t("settings.server.rolesTitle")}</Text>
            <SheetCard>
              <SheetRow label={t("settings.server.targetRunnerLabel")} hint={t("settings.server.targetRunnerHint")}>
                <ToggleSwitch testID="migration-target-runner-toggle" accessibilityLabel={t("settings.server.targetRunnerLabel")} checked={cloudForm().enrollTargetRunner} onChange={(on) => patchCloudForm({ enrollTargetRunner: on })} />
              </SheetRow>
              <SheetRow label={t("settings.server.localRunnerLabel")} hint={t("settings.server.localRunnerHint")}>
                <ToggleSwitch testID="migration-local-runner-toggle" accessibilityLabel={t("settings.server.localRunnerLabel")} checked={cloudForm().enrollLocalRunner} onChange={(on) => patchCloudForm({ enrollLocalRunner: on })} />
              </SheetRow>
            </SheetCard>
            <Button
              testID="migration-cloud-options-toggle"
              onPress={() => cloudOptionsOpen.update((v) => !v)}
              class="flex-row items-center gap-1.5 self-start px-1 pt-1 py-0.5"
            >
              <FoldChevron open={cloudOptionsOpen()} />
              <Text class="text-[12px] font-medium text-muted-foreground">{t("settings.server.cloudOptionsTitle")}</Text>
            </Button>
            <If when={cloudOptionsOpen()}>
            <SheetCard>
              <SheetRow label={t("settings.server.autoBootstrapLabel")} hint={t("settings.server.autoBootstrapHint")}>
                <ToggleSwitch testID="migration-bootstrap-toggle" accessibilityLabel={t("settings.server.autoBootstrapLabel")} checked={cloudForm().autoBootstrap} onChange={(on) => patchCloudForm({ autoBootstrap: on })} />
              </SheetRow>
              <If when={cloudForm().autoBootstrap}>
                <SheetRow label={t("settings.server.transportLabel")}>
                  <SegmentedControl testIDPrefix="migration-transport" value={cloudForm().transport} options={transportOptions()} onChange={(id) => patchCloudForm({ transport: id as MoveHostBootstrapTransport })} />
                </SheetRow>
                <SheetRow label={t("settings.server.sshTargetLabel")}>
                  <Input {...LITERAL_TEXT} testID="migration-ssh-target-input" value={cloudForm().sshTarget} onChange={(e) => patchCloudForm({ sshTarget: e.value })} placeholder={t("settings.server.sshTargetPlaceholder")} class={SHEET_INPUT} style={{ width: 260 }} />
                </SheetRow>
                <SheetRow label={t("settings.server.sshUserLabel")}>
                  <Input {...LITERAL_TEXT} testID="migration-ssh-user-input" value={cloudForm().loginUser} onChange={(e) => patchCloudForm({ loginUser: e.value })} placeholder={t("settings.server.sshUserPlaceholder")} class={SHEET_INPUT} style={{ width: 260 }} />
                </SheetRow>
                <SheetRow label={t("settings.server.sshPortLabel")}>
                  <Input {...LITERAL_TEXT} testID="migration-ssh-port-input" value={cloudForm().port} onChange={(e) => patchCloudForm({ port: e.value })} placeholder={t("settings.server.sshPortPlaceholder")} class={SHEET_INPUT} style={{ width: 260 }} />
                </SheetRow>
                <SheetRow label={t("settings.server.litestreamBucketLabel")}>
                  <Input {...LITERAL_TEXT} testID="migration-litestream-bucket-input" value={cloudForm().litestreamBucket} onChange={(e) => patchCloudForm({ litestreamBucket: e.value })} placeholder={t("settings.server.litestreamBucketPlaceholder")} class={SHEET_INPUT} style={{ width: 260 }} />
                </SheetRow>
                <If when={cloudForm().litestreamBucket.trim().length > 0}>
                  <SheetRow label={t("settings.server.litestreamPathLabel")}>
                    <Input {...LITERAL_TEXT} testID="migration-litestream-path-input" value={cloudForm().litestreamPath} onChange={(e) => patchCloudForm({ litestreamPath: e.value })} placeholder={t("settings.server.litestreamPathPlaceholder")} class={SHEET_INPUT} style={{ width: 260 }} />
                  </SheetRow>
                  <SheetRow label={t("settings.server.litestreamEndpointLabel")}>
                    <Input {...LITERAL_TEXT} testID="migration-litestream-endpoint-input" value={cloudForm().litestreamEndpoint} onChange={(e) => patchCloudForm({ litestreamEndpoint: e.value })} placeholder={t("settings.server.litestreamEndpointPlaceholder")} class={SHEET_INPUT} style={{ width: 260 }} />
                  </SheetRow>
                  <SheetRow label={t("settings.server.litestreamRegionLabel")}>
                    <Input {...LITERAL_TEXT} testID="migration-litestream-region-input" value={cloudForm().litestreamRegion} onChange={(e) => patchCloudForm({ litestreamRegion: e.value })} placeholder={t("settings.server.litestreamRegionPlaceholder")} class={SHEET_INPUT} style={{ width: 260 }} />
                  </SheetRow>
                </If>
              </If>
              <SheetRow label={t("settings.server.compactBackupLabel")} hint={t("settings.server.compactBackupHint")}>
                <ToggleSwitch testID="migration-compact-backup-toggle" accessibilityLabel={t("settings.server.compactBackupLabel")} checked={cloudForm().compactLocalBackup || cloudForm().deleteLocalAfterVerified} disabled={cloudForm().deleteLocalAfterVerified} onChange={(on) => patchCloudForm({ compactLocalBackup: on })} />
              </SheetRow>
              <SheetRow label={t("settings.server.deleteLocalLabel")} hint={t("settings.server.deleteLocalHint")}>
                <ToggleSwitch testID="migration-delete-local-toggle" accessibilityLabel={t("settings.server.deleteLocalLabel")} checked={cloudForm().deleteLocalAfterVerified} onChange={(on) => patchCloudForm({ deleteLocalAfterVerified: on, ...(on ? { compactLocalBackup: true } : {}) })} />
              </SheetRow>
            </SheetCard>
            </If>
            <InlineErrorSlot testID="migration-options-error" compact message={cloudFormError()} />
          </View>
        </If>
        <SignInForm
          url={pickedUrl()}
          onUrlChange={(next) => pickedUrl.set(next)}
          label={moving() ? t("settings.server.moveConfirm") : t("settings.server.connectConfirm")}
          showRunTasksHere={moving() ? false : undefined}
          onSubmit={submit}
          onCancel={close}
        />
      </If>
    </FormSheet>
  );
}
