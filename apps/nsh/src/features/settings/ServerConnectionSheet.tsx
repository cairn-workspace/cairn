import { effect, signal, Text, untracked, View } from "nsh";
import { fetchLanHosts, type HostContent } from "../../api/auth-and-machines";
import { discoverLanHosts } from "../../api/this-computer";
import { t } from "../../i18n";
import {
  connectionError,
  hostConfig,
  leaveOccupiedServer,
  moveToServer,
  occupiedServer,
  pairingBusy,
  replaceOccupiedServer,
  savedHosts,
  type SignIn,
  signInTo,
  useOccupiedServer,
} from "../../store/app-store";
import { InlineError } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { MacButton } from "../../ui/primitives";
import { FormSheet, SheetButton, SheetCard, SheetChoice, SheetFooter } from "../../ui/settings-parts";
import { SignInForm } from "../shell/SignInForm";

export type ServerConnectionMode = "move" | "switch";

interface TargetServerCandidate {
  id: string;
  name: string;
  url: string;
  source: "saved" | "lan";
}

export const serverConnectionMode = signal<ServerConnectionMode | null>(null);

export function openServerConnectionSheet(mode: ServerConnectionMode): void {
  connectionError.set(null);
  serverConnectionMode.set(mode);
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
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
      <If when={connectionError()}>
        {(message) => <InlineError testID="occupied-error" message={message()} class="mt-3" />}
      </If>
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
  const discovering = signal(false);
  const moving = () => serverConnectionMode() === "move";

  const scanTargets = async () => {
    discovering.set(true);
    try {
      const host = untracked(hostConfig);
      const fromServer = host ? await fetchLanHosts(host).catch(() => []) : [];
      const fromLocal = host?.source === "this-computer" ? await discoverLanHosts().catch(() => []) : [];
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
    } finally {
      discovering.set(false);
    }
  };

  effect(() => {
    const mode = serverConnectionMode();
    if (!mode) return;
    untracked(() => {
      pickedUrl.set("");
      void scanTargets();
    });
  });

  const candidates = (): TargetServerCandidate[] => {
    const active = hostConfig();
    const activeUrl = active?.url ? normalizeUrl(active.url) : "";
    const seen = new Set<string>();
    const list: TargetServerCandidate[] = [];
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
    return list;
  };

  const close = () => {
    leaveOccupiedServer();
    serverConnectionMode.set(null);
  };

  const submit = async (signIn: SignIn) => {
    const connected = await (moving() ? moveToServer(signIn) : signInTo(signIn));
    if (connected) serverConnectionMode.set(null);
    return connected;
  };

  return (
    <FormSheet
      testID="server-sheet"
      open={serverConnectionMode() !== null}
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
                      {`${item().url} · ${item().source === "saved" ? t("settings.server.sourceSaved") : t("settings.server.sourceLan")}`}
                    </Text>
                  </View>
                  <MacButton
                    testID={`server-pick-${idx()}`}
                    label={t("settings.server.useTarget")}
                    onPress={() => pickedUrl.set(item().url)}
                  />
                </View>
              )}
            </Each>
          </SheetCard>
        </View>
        <SignInForm
          url={pickedUrl()}
          onUrlChange={(next) => pickedUrl.set(next)}
          label={moving() ? t("settings.server.moveConfirm") : t("settings.server.connectConfirm")}
          onSubmit={submit}
          onCancel={close}
        />
      </If>
    </FormSheet>
  );
}
