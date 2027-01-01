import { effect, openUrl, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import {
  confirmMachineEnrollment,
  fetchRunnerInstallRoutes,
  fetchTailnetPeers,
  startTailnetBootstrapJob,
  type TailnetBootstrapJobInfo,
  type TailnetPeerInfo,
} from "../../api/cairn-client";
import { t } from "../../i18n";
import { openCairnDocs } from "../../lib/docs-links";
import { collectRunnerInstallOrigins, type RunnerInstallCandidate } from "../../lib/remote-url";
import { PUBLISHED_PACKAGES } from "../../../../../packages/shared/src/ui-tokens/brand";
import {
  hostConfig,
  openSettings,
  refreshBootstrapQuiet,
  showToast,
  traceLocale,
} from "../../store/app-store";
import { ClippedText } from "../../ui/clipped-text";
import { CopyButton } from "../../ui/copy-button";
import { SHEET_INPUT } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { SegmentedControl } from "../../ui/option-row";
import { MacButton, PopUpButton } from "../../ui/primitives";
import { RefreshButton } from "../../ui/refresh-button";
import { FormSheet, SheetCard } from "../../ui/settings-parts";

export function AddRunnerSheet(props: { open: boolean; onClose: () => void }) {
  const addTab = signal<"desktop" | "cli">("desktop");
  const resolvingRoute = signal(false);
  const candidates = signal<RunnerInstallCandidate[]>([]);
  const pickedOrigin = signal("");
  const tailnetPeers = signal<TailnetPeerInfo[]>([]);
  const tailnetJobs = signal<TailnetBootstrapJobInfo[]>([]);
  const tailnetLoading = signal(false);
  const bootstrappingPeerId = signal("");
  const approveCode = signal("");
  const approvingCode = signal(false);

  const loadTailnet = (showSpinner = true) => {
    const host = hostConfig();
    if (!host) return;
    if (showSpinner) tailnetLoading.set(true);
    void fetchTailnetPeers(host)
      .then((res) => {
        tailnetPeers.set(res.peers);
        tailnetJobs.set(Array.isArray(res.jobs) ? res.jobs : []);
      })
      .catch(() => {
        tailnetPeers.set([]);
        tailnetJobs.set([]);
      })
      .finally(() => tailnetLoading.set(false));
  };

  const prepareAdd = () => {
    const initial = collectRunnerInstallOrigins({ hostUrl: hostConfig()?.url });
    candidates.set(initial);
    pickedOrigin.set(initial[0]?.origin ?? "");
    addTab.set("desktop");
    approveCode.set("");
    const host = hostConfig();
    if (!host) return;
    resolvingRoute.set(true);
    void fetchRunnerInstallRoutes(host)
      .then((res) => {
        const next = collectRunnerInstallOrigins({
          hostUrl: host.url,
          tailscale: res.tailscale
            ? {
                state: (res.tailscale.state ?? "off") as "ready" | "off",
                url: res.tailscale.url ?? null,
              }
            : null,
          routes: res.routes,
        });
        candidates.set(next);
        if (!next.some((c) => c.origin === pickedOrigin())) {
          pickedOrigin.set(next[0]?.origin ?? "");
        }
      })
      .finally(() => resolvingRoute.set(false));
    loadTailnet(false);
  };

  effect(() => {
    if (props.open) untracked(prepareAdd);
  });

  const activeCandidate = () =>
    candidates().find((c) => c.origin === pickedOrigin()) ?? candidates()[0] ?? null;
  const activeOrigin = () => activeCandidate()?.origin ?? "";
  const installCmd = () => {
    const origin = activeOrigin();
    return origin ? `curl -fsSL ${origin}/install-runner.sh | sh` : "";
  };
  const startCmd = () => {
    const origin = activeOrigin();
    return origin ? `${PUBLISHED_PACKAGES.cli.command} start --server ${origin}` : "";
  };

  const submitApproveCode = async () => {
    const host = hostConfig();
    const cleaned = approveCode().trim().toUpperCase();
    if (!host || cleaned.replace(/[\s-]/g, "").length !== 8) return;
    approvingCode.set(true);
    try {
      await confirmMachineEnrollment(host, { code: cleaned });
      approveCode.set("");
      showToast(t("machinesSec.approvedToast"));
      void refreshBootstrapQuiet();
    } catch (err) {
      showToast(t("machinesSec.approveFailed", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      approvingCode.set(false);
    }
  };

  const bootstrapPeer = async (peer: TailnetPeerInfo) => {
    const host = hostConfig();
    if (!host) return;
    bootstrappingPeerId.set(peer.id);
    try {
      await startTailnetBootstrapJob(host, { peerId: peer.id });
      showToast(t("machinesSec.connectStarted", { name: peer.name }));
      loadTailnet(false);
    } catch (err) {
      showToast(t("machinesSec.connectFailed", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      bootstrappingPeerId.set("");
    }
  };

  return (
    <FormSheet
      testID="add-machine-sheet"
      open={props.open}
      width={600}
      icon={<Icon name="monitor" size={18} tone="fg" />}
      title={t("machinesSec.addTitle")}
      confirm={t("machinesSec.done")}
      onConfirm={props.onClose}
      onClose={props.onClose}
    >
      <View class="gap-3">
        <View testID="add-runner-discovery">
          <SheetCard>
            <View class="flex-row items-center justify-between px-3.5 py-2 border-b-[0.5px] border-hairline/70">
              <Text class="text-[12px] font-medium text-muted-foreground">
                {tailnetPeers().length > 0
                  ? t("machinesSec.tailnetFound", { count: tailnetPeers().length })
                  : t("machinesSec.addRunnerDiscoveryTitle")}
              </Text>
              <RefreshButton
                testID="tailnet-refresh-btn"
                accessibilityLabel={t("machinesSec.tailnetRefresh")}
                loading={tailnetLoading()}
                onPress={() => loadTailnet(true)}
              />
            </View>
            <If when={tailnetPeers().length === 0}>
              <View testID="tailnet-empty-state" class="px-3.5 py-2.5 flex-row items-center justify-between gap-2">
                <Text class="flex-1 min-w-0 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {tailnetLoading() ? t("machinesSec.tailnetScanning") : t("machinesSec.addRunnerDiscoveryEmptyCompact")}
                </Text>
              </View>
            </If>
            <Each of={tailnetPeers()} key={(p) => p.id}>
              {(p) => {
                const canAdd = () => p().readiness === "ready" && p().enrolledMachineId === null;
                const latestJob = () => tailnetJobs().find((j) => j.peerId === p().id) ?? null;
                const badge = () =>
                  p().enrolledMachineId !== null
                    ? t("machinesSec.connectedBadge")
                    : p().readiness === "ready"
                      ? t("machinesSec.tailnetCanAdd")
                      : p().readiness === "needs-ssh"
                        ? t("machinesSec.tailnetNeedSsh")
                        : p().readiness === "offline"
                          ? t("machinesSec.offline")
                          : t("machinesSec.tailnetManual");
                const subtitle = () =>
                  `${p().os}${p().address ? ` · ${p().address}` : ""} · ${badge()}`;
                return (
                  <View
                    testID={`tailnet-peer-${p().id}`}
                    class="gap-1.5 px-3.5 py-2.5 border-b-[0.5px] border-hairline/60 last:border-b-0"
                  >
                    <View class="flex-row items-center gap-2.5">
                      <Icon name={p().os === "linux" ? "server" : "laptop"} size={16} tone="muted" />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <ClippedText class="text-[13px] font-medium text-foreground" text={p().name} />
                        <ClippedText class="text-[12px] text-muted-foreground" text={subtitle()} />
                      </View>
                      <If when={latestJob()?.consentUrl}>
                        <MacButton
                          testID={`tailnet-consent-${p().id}`}
                          label={t("machinesSec.tailnetConsentBtn")}
                          onPress={() => {
                            const url = latestJob()?.consentUrl;
                            if (url) void openUrl(url);
                          }}
                        />
                      </If>
                      <If when={canAdd() && !latestJob()?.consentUrl}>
                        <MacButton
                          testID={`tailnet-add-${p().id}`}
                          label={t("machinesSec.oneClickConnect")}
                          busy={bootstrappingPeerId() === p().id}
                          disabled={Boolean(bootstrappingPeerId())}
                          onPress={() => void bootstrapPeer(p())}
                        />
                      </If>
                    </View>
                    <If when={latestJob()?.status === "failed" && Boolean(latestJob()?.message)}>
                      <Text class="pl-6 text-[11px] text-status-waiting">
                        {latestJob()?.message ?? ""}
                      </Text>
                    </If>
                  </View>
                );
              }}
            </Each>
          </SheetCard>
        </View>

        <If when={candidates().length > 1}>
          <View class="flex-row items-center justify-between gap-2 px-0.5">
            <Text class="text-[12px] text-muted-foreground">{t("machinesSec.connectUrlLabel")}</Text>
            <PopUpButton
              testID="add-machine-origin-picker"
              accessibilityLabel={t("machinesSec.selectConnectUrl")}
              value={activeCandidate()?.label ?? activeOrigin()}
              items={() =>
                candidates().map((c) => ({
                  label: `${c.label} · ${c.origin}`,
                  checked: c.origin === activeOrigin(),
                  onSelect: () => pickedOrigin.set(c.origin),
                }))
              }
            />
          </View>
        </If>

        <View class="gap-2">
          <Text class="px-0.5 text-[12px] font-medium text-muted-foreground">
            {t("machinesSec.addRunnerManualHeading")}
          </Text>
          <SegmentedControl
            value={addTab()}
            options={[
              { id: "desktop", label: t("machinesSec.tab.desktop") },
              { id: "cli", label: t("machinesSec.tab.cli") },
            ]}
            testIDPrefix="add-machine-tab"
            fullWidth
            onChange={(id) => addTab.set(id as "desktop" | "cli")}
          />
        </View>

        <If when={resolvingRoute() && candidates().length === 0}>
          <SheetCard>
            <View class="px-3.5 py-4">
              <Text class="text-[12px] text-muted-foreground">{t("machinesSec.detectingUrl")}</Text>
            </View>
          </SheetCard>
        </If>

        <If when={!resolvingRoute() && candidates().length === 0}>
          <SheetCard>
            <View testID="add-machine-loopback-warning" class="gap-2.5 px-3.5 py-3">
              <View class="flex-row items-start gap-2">
                <Icon name="info" size={16} tone="waiting" />
                <View class="flex-1 gap-1">
                  <Text class="text-[13px] font-medium text-foreground">{t("machinesSec.noRemoteTitle")}</Text>
                  <Text class="text-[12px] text-muted-foreground">{t("machinesSec.noRemoteDesc")}</Text>
                </View>
              </View>
              <View class="flex-row justify-end">
                <MacButton
                  testID="add-machine-open-remote"
                  label={t("machinesSec.goRemote")}
                  onPress={() => {
                    props.onClose();
                    openSettings("remote");
                  }}
                />
              </View>
            </View>
          </SheetCard>
        </If>

        <If when={addTab() === "desktop" && Boolean(activeOrigin())}>
          <SheetCard>
            <View class="flex-row items-center justify-between gap-3 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-[13px] font-medium text-foreground">{t("machinesSec.step1DesktopTitle")}</Text>
                <Text class="text-[12px] text-muted-foreground">{t("machinesSec.step1DesktopDesc")}</Text>
              </View>
              <MacButton
                testID="add-machine-download-desktop"
                label={t("machinesSec.downloadDesktop")}
                onPress={() => void openCairnDocs(traceLocale(), "install")}
              />
            </View>
            <View class="gap-1.5 px-3.5 py-2.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-[13px] font-medium text-foreground">{t("machinesSec.step2DesktopTitle")}</Text>
                <Text class="text-[11px] text-muted-foreground">{activeCandidate()?.label ?? ""}</Text>
              </View>
              <View class="flex-row items-center gap-2">
                <Text
                  testID="desktop-server-url"
                  class="flex-1 min-w-0 font-mono text-[12px] text-foreground"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                >
                  {activeOrigin()}
                </Text>
                <CopyButton
                  testID="copy-desktop-url"
                  text={activeOrigin}
                  label={t("machinesSec.copyServerUrl")}
                  copiedLabel={t("machinesSec.copiedServerUrl")}
                />
              </View>
              <Text class="text-[12px] text-muted-foreground">{t("machinesSec.step2DesktopHint")}</Text>
            </View>
          </SheetCard>
        </If>

        <If when={addTab() === "cli" && Boolean(activeOrigin())}>
          <View class="gap-2.5">
            <SheetCard>
              <View class="gap-1.5 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.cliStep1")}</Text>
                  <Text testID="cli-install-source" class="text-[11px] text-muted-foreground">
                    {activeCandidate()?.label ?? ""}
                  </Text>
                </View>
                <View class="flex-row items-center gap-2">
                  <Text
                    testID="cli-install-cmd"
                    class="flex-1 min-w-0 font-mono text-[12px] text-foreground"
                    style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                  >
                    {installCmd()}
                  </Text>
                  <CopyButton
                    testID="copy-cli-install"
                    text={installCmd}
                    label={t("machinesSec.copyInstall")}
                    copiedLabel={t("machinesSec.copiedInstall")}
                  />
                </View>
              </View>
              <View class="gap-1.5 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
                <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.cliStep2")}</Text>
                <View class="flex-row items-center gap-2">
                  <Text
                    testID="cli-start-cmd"
                    class="flex-1 min-w-0 font-mono text-[12px] text-foreground"
                    style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                  >
                    {startCmd()}
                  </Text>
                  <CopyButton
                    testID="copy-cli-start"
                    text={startCmd}
                    label={t("machinesSec.copyStart")}
                    copiedLabel={t("machinesSec.copiedStart")}
                  />
                </View>
              </View>
              <View class="gap-1.5 px-3.5 py-2.5">
                <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.cliStep3")}</Text>
                <View class="flex-row items-center gap-2">
                  <Input
                    testID="cli-approve-code-input"
                    value={approveCode()}
                    onChange={(e) => approveCode.set(e.value.toUpperCase())}
                    placeholder="XXXX-XXXX"
                    class={`${SHEET_INPUT} font-mono flex-1`}
                  />
                  <MacButton
                    testID="cli-approve-code-btn"
                    label={t("machinesSec.approve")}
                    variant="primary"
                    busy={approvingCode()}
                    disabled={approveCode().replace(/[\s-]/g, "").length !== 8 || approvingCode()}
                    onPress={() => void submitApproveCode()}
                  />
                </View>
              </View>
            </SheetCard>
            <Text class="px-1 text-[12px] text-muted-foreground">{t("machinesSec.cliHint")}</Text>
          </View>
        </If>
      </View>
    </FormSheet>
  );
}
