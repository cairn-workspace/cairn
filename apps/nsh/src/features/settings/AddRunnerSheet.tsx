import { cleanup, effect, openUrl, signal, Text, untracked, View } from "nsh";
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
  const startingPeerId = signal("");
  const peerErrors = signal<Record<string, string>>({});
  const approveCode = signal("");
  const approvingCode = signal(false);
  const openedConsentKeys = new Set<string>();
  let tailnetInFlight = false;
  let openGeneration = 0;

  const isActiveJob = (job: TailnetBootstrapJobInfo | null | undefined): boolean =>
    job?.status === "installing" || job?.status === "enrolling" || job?.status === "starting";

  const openConsentOnce = (job: TailnetBootstrapJobInfo | null | undefined) => {
    if (!isActiveJob(job) || !job?.consentUrl) return;
    const key = `${job.id}:${job.consentUrl}`;
    if (openedConsentKeys.has(key)) return;
    openedConsentKeys.add(key);
    void openUrl(job.consentUrl);
  };

  const loadTailnet = (showSpinner = true) => {
    const host = hostConfig();
    if (!host || (!showSpinner && tailnetInFlight)) return;
    const gen = openGeneration;
    tailnetInFlight = true;
    if (showSpinner) tailnetLoading.set(true);
    void fetchTailnetPeers(host)
      .then((res) => {
        if (gen !== openGeneration) return;
        const prevActivePeers = new Set(
          tailnetJobs()
            .filter((j) => isActiveJob(j))
            .map((j) => j.peerId),
        );
        const nextJobs = Array.isArray(res.jobs) ? res.jobs : [];
        tailnetPeers.set(res.peers);
        tailnetJobs.set(nextJobs);
        for (const job of nextJobs) openConsentOnce(job);
        const becameOnline =
          prevActivePeers.size > 0 &&
          (nextJobs.some((j) => prevActivePeers.has(j.peerId) && j.status === "online") ||
            res.peers.some((peer) => prevActivePeers.has(peer.id) && peer.enrolledMachineId !== null));
        if (becameOnline) void refreshBootstrapQuiet();
      })
      .catch(() => {
        if (gen !== openGeneration || !showSpinner) return;
        tailnetPeers.set([]);
        tailnetJobs.set([]);
      })
      .finally(() => {
        tailnetInFlight = false;
        if (gen === openGeneration) tailnetLoading.set(false);
      });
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
    if (props.open) {
      openGeneration += 1;
      openedConsentKeys.clear();
      peerErrors.set({});
      untracked(prepareAdd);
    } else {
      openGeneration += 1;
    }
  });

  effect(() => {
    const shouldPoll =
      props.open && (Boolean(startingPeerId()) || tailnetJobs().some((j) => isActiveJob(j)));
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      loadTailnet(false);
    }, 1500);
    cleanup(() => clearInterval(timer));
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
    startingPeerId.set(peer.id);
    peerErrors.set({ ...peerErrors(), [peer.id]: "" });
    try {
      const job = await startTailnetBootstrapJob(host, { peerId: peer.id });
      if (job && typeof job.id === "string") {
        tailnetJobs.set([job, ...tailnetJobs().filter((j) => j.id !== job.id)]);
        openConsentOnce(job);
      }
      loadTailnet(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      peerErrors.set({ ...peerErrors(), [peer.id]: message });
    } finally {
      startingPeerId.set("");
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
                const latestJob = () => tailnetJobs().find((j) => j.peerId === p().id) ?? null;
                const isConnected = () => p().enrolledMachineId !== null || latestJob()?.status === "online";
                const canAdd = () => p().readiness === "ready" && !isConnected();
                const connecting = () => startingPeerId() === p().id || isActiveJob(latestJob());
                const consentUrl = () => (isActiveJob(latestJob()) ? (latestJob()?.consentUrl ?? null) : null);
                const failureText = () => {
                  const localErr = peerErrors()[p().id];
                  if (localErr) return localErr;
                  const job = latestJob();
                  if (job && (job.status === "failed" || job.status === "interrupted")) {
                    return job.message || t("machinesSec.connectFailed", { message: job.status });
                  }
                  return "";
                };
                const badge = () =>
                  isConnected()
                    ? t("machinesSec.connectedBadge")
                    : consentUrl()
                      ? t("machinesSec.tailnetAwaitingApproval")
                      : connecting()
                        ? t("machinesSec.tailnetConnecting")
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
                      <If when={Boolean(consentUrl())}>
                        <MacButton
                          testID={`tailnet-consent-${p().id}`}
                          label={t("machinesSec.tailnetConsentBtn")}
                          onPress={() => {
                            const url = consentUrl();
                            if (url) void openUrl(url);
                          }}
                        />
                      </If>
                      <If when={canAdd() && !consentUrl()}>
                        <MacButton
                          testID={`tailnet-add-${p().id}`}
                          label={connecting() ? t("machinesSec.tailnetConnecting") : t("machinesSec.oneClickConnect")}
                          busy={connecting()}
                          disabled={connecting()}
                          onPress={() => void bootstrapPeer(p())}
                        />
                      </If>
                    </View>
                    <If when={Boolean(failureText())}>
                      <Text testID={`tailnet-error-${p().id}`} class="pl-6 text-[11px] text-status-waiting">
                        {failureText()}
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
          </View>
        </If>
      </View>
    </FormSheet>
  );
}
