import { effect, openUrl, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { notifyTranscriptMediaLoaded } from "../../lib/transcript-follow";
import { t } from "../../i18n";
import { type ConnectorCardContent, safeConnectorActionUrl } from "../../lib/code-card";
import { githubPermissionsText } from "../../lib/github-permissions";
import { buildMcpDirectory, type DirectoryAppEntry } from "../../lib/mcp-directory";
import {
  cancelGithubAuth,
  composioToolkits,
  confirmConnectorRequest,
  connectedApps,
  connectingAppId,
  declineConnectorRequest,
  githubCode,
  openSettings,
} from "../../store/app-store";
import { addAppResult, cancelPendingAppOAuth, pendingOAuthApps } from "../../store/app-store/settings";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { AppBrandTile, Icon } from "../../ui/icons";
import { CARD_ROW } from "../../ui/notice-card";
import { MacButton } from "../../ui/primitives";
import { SheetButton } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";

function normalizeKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function findConnectedMatch(card: ConnectorCardContent) {
  const slugLower = card.slug.toLowerCase();
  const nameKey = normalizeKey(card.name);
  return (
    connectedApps().find(
      (app) =>
        app.status === "connected" &&
        (app.slug.toLowerCase() === slugLower ||
          app.id.toLowerCase() === slugLower ||
          (app.catalogId !== undefined && app.catalogId.toLowerCase() === slugLower) ||
          normalizeKey(app.title) === nameKey),
    ) ?? null
  );
}

function findDirectoryEntry(card: ConnectorCardContent): DirectoryAppEntry | null {
  const dir = buildMcpDirectory(connectedApps(), { composio: composioToolkits() });
  const slugLower = card.slug.toLowerCase();
  const nameKey = normalizeKey(card.name);
  return (
    dir.find(
      (entry) =>
        entry.id.toLowerCase() === slugLower ||
        entry.key === nameKey ||
        normalizeKey(entry.name) === nameKey,
    ) ?? null
  );
}

function Receipt(props: { card: ConnectorCardContent; onReopen: () => void }) {
  const linked = () => props.card.connected;
  const reason = () => props.card.reason ?? "connect";
  const receiptText = () => {
    const label = linked()?.label ?? props.card.name;
    if (linked()) {
      if (reason() === "permissions") return t("connectorCard.permissionsUpdated", { name: label });
      if (reason() === "reauth") return t("connectorCard.reauthed", { name: label });
      return t("connectorCard.connected", { name: label });
    }
    if (reason() === "permissions") return t("connectorCard.permissionsDeclined", { name: props.card.name });
    if (reason() === "reauth") return t("connectorCard.reauthDeclined", { name: props.card.name });
    return t("connectorCard.declined", { name: props.card.name });
  };
  return (
    <View testID={`connector-receipt-${props.card.requestId}`} class="h-12 flex-row items-center gap-3 px-2.5">
      <AppBrandTile slug={props.card.slug} name={props.card.name} logoUrl={props.card.logoUrl ?? null} size={28} />
      <Text class={`min-w-0 shrink ${CARD_ROW.title}`} style={{ numberOfLines: 1 }}>
        {receiptText()}
      </Text>
      <If
        when={linked()}
        else={
          <MacButton
            testID="connector-reopen"
            label={
              reason() === "permissions"
                ? t("connectorCard.permissionsReopen")
                : reason() === "reauth"
                  ? t("connectorCard.reauth")
                  : t("connectorCard.connectNow")
            }
            onPress={props.onReopen}
          />
        }
      >
        <Icon name="check" size={16} tone="running" />
      </If>
    </View>
  );
}

export function ConnectorCard(props: { card: ConnectorCardContent }) {
  const action = useFallibleAction<"connect" | "decline">({ resetOn: () => props.card.requestId });
  const lastAction = signal<"connect" | "decline">("connect");
  const reopened = signal(false);
  const initiated = signal(false);
  const permissionsOpened = signal(false);
  const reason = () => props.card.reason ?? "connect";
  const actionUrl = () => safeConnectorActionUrl(props.card.actionUrl);
  const reopen = () => {
    reopened.set(true);
    notifyTranscriptMediaLoaded();
  };
  const asking = () => props.card.status === "waiting" || (reopened() && props.card.status === "declined");
  const directoryEntry = () => findDirectoryEntry(props.card);
  const matchedConnected = () => findConnectedMatch(props.card);
  const entryId = () => directoryEntry()?.id ?? props.card.slug;
  const waitingOAuth = () => pendingOAuthApps().has(entryId());
  const starting = () =>
    action.pendingKey() === "connect" ||
    connectingAppId() === entryId() ||
    (entryId() === "github" && githubCode() !== null);

  effect(() => {
    const connected = matchedConnected();
    const shouldSettle = initiated() && asking() && connected !== null && !action.pending();
    if (!shouldSettle || connected === null) return;
    untracked(() => {
      initiated.set(false);
      void action.run(
        async () => {
          const err = await confirmConnectorRequest(props.card.requestId, connected.id);
          if (err) return { ok: false, error: err };
          reopened.set(false);
          return { ok: true };
        },
        { key: "connect" },
      );
    });
  });

  const confirmPermissions = () =>
    action.run(
      async () => {
        const err = await confirmConnectorRequest(props.card.requestId, matchedConnected()?.id);
        permissionsOpened.set(false);
        if (err) return { ok: false, error: err };
        reopened.set(false);
        return { ok: true };
      },
      { key: "connect" },
    );

  const connect = () => {
    if (action.pending()) return;
    lastAction.set("connect");
    if (reason() === "permissions") {
      const url = actionUrl();
      if (url !== null && !permissionsOpened()) {
        permissionsOpened.set(true);
        void openUrl(url);
        return;
      }
      return confirmPermissions();
    }
    const existing = matchedConnected();
    if (existing !== null && reason() !== "reauth") {
      return action.run(
        async () => {
          const err = await confirmConnectorRequest(props.card.requestId, existing.id);
          if (err) return { ok: false, error: err };
          reopened.set(false);
          return { ok: true };
        },
        { key: "connect" },
      );
    }
    const entry = directoryEntry();
    if (entry === null) {
      openSettings("apps");
      return;
    }
    initiated.set(true);
    return action.run(
      async () => {
        const res = await addAppResult(entry);
        if (!res.ok) {
          initiated.set(false);
          return res;
        }
        if (pendingOAuthApps().has(entry.id)) return { ok: true };
        const nowConnected = findConnectedMatch(props.card);
        if (nowConnected !== null) {
          const err = await confirmConnectorRequest(props.card.requestId, nowConnected.id);
          if (err) return { ok: false, error: err };
          reopened.set(false);
        }
        return { ok: true };
      },
      { key: "connect" },
    );
  };

  const leave = () => {
    if (action.pending()) return;
    if (waitingOAuth()) cancelPendingAppOAuth(entryId());
    if (entryId() === "github" && githubCode() !== null) cancelGithubAuth();
    initiated.set(false);
    action.clearError();
    if (reopened()) {
      reopened.set(false);
      return;
    }
    lastAction.set("decline");
    return action.run(() => declineConnectorRequest(props.card.requestId), { key: "decline" });
  };

  const retry = () => {
    if (lastAction() === "decline") void leave();
    else if (reason() === "permissions") void confirmPermissions();
    else void connect();
  };

  return (
    <View
      testID={`connector-card-${props.card.requestId}`}
      style={{ borderCurve: "continuous" }}
      class={`mt-1 max-w-full self-start overflow-hidden rounded-[16px] ${CARD_ROW.fill} ${asking() ? "w-[520px]" : ""}`}
    >
      <If when={asking()} else={<Receipt card={props.card} onReopen={reopen} />}>
        <View class="gap-3 p-2.5">
          <View class="flex-row items-start gap-3">
            <AppBrandTile slug={props.card.slug} name={props.card.name} logoUrl={props.card.logoUrl ?? null} size={28} />
            <View class="min-w-0 flex-1">
              <Text class={CARD_ROW.title}>
                {reason() === "permissions"
                  ? t("connectorCard.permissionsTitle", { name: props.card.name })
                  : reason() === "reauth"
                    ? t("connectorCard.reauthTitle", { name: props.card.name })
                    : t("connectorCard.title", { name: props.card.name })}
              </Text>
              <Text class={CARD_ROW.detail}>{props.card.description}</Text>
              <If when={(props.card.missingPermissions?.length ?? 0) > 0}>
                <Text testID="connector-missing-permissions" class={CARD_ROW.detail}>
                  {t("connectorCard.missingPermissions", {
                    permissions: githubPermissionsText(props.card.missingPermissions ?? []),
                  })}
                </Text>
              </If>
            </View>
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <Button
              testID="connector-decline"
              disabled={action.pending()}
              onPress={() => void leave()}
              class={`h-[30px] items-center justify-center rounded-full px-3 ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <Text class="text-[13px] text-foreground">
                {reopened() || waitingOAuth()
                  ? t("connectorCard.cancel")
                  : reason() === "permissions"
                    ? t("connectorCard.permissionsDecline")
                    : reason() === "reauth"
                      ? t("connectorCard.reauthDecline")
                      : t("connectorCard.decline")}
              </Text>
            </Button>
            <SheetButton
              testID="connector-connect"
              label={
                waitingOAuth()
                  ? t("connectorCard.waitingSignIn")
                  : reason() === "permissions"
                    ? permissionsOpened() || actionUrl() === null
                      ? t("connectorCard.confirmPermissions")
                      : t("connectorCard.acceptPermissions")
                    : reason() === "reauth"
                      ? t("connectorCard.reauth")
                      : matchedConnected() !== null
                        ? t("connectorCard.continue")
                        : t("connectorCard.connect")
              }
              primary
              keys={waitingOAuth() ? undefined : ["\u21b5"]}
              busy={starting()}
              disabled={starting() || waitingOAuth()}
              onPress={() => void connect()}
            />
          </View>
          <InlineErrorSlot
            slotTestID="connector-problem-slot"
            testID="connector-problem"
            message={action.error()}
            onRetry={retry}
            onDismiss={action.clearError}
          />
        </View>
      </If>
    </View>
  );
}
