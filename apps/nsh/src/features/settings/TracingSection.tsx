import { cleanup, openUrl, signal, Text, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import type { TracingService, TracingSettings, TracingUpdateBody } from "../../api/tracing";
import { t } from "../../i18n";
import { formatRelativeAge } from "../../lib/format";
import { showToast } from "../../lib/toast";
import { connectionOf, isChanged, isComplete, isLoopback, isWebAddress, keepsSavedKey, serviceLabel, serviceMark, TRACING_SERVICES, type TracingDraft } from "../../lib/tracing";
import { checkTracing, loadTracing, saveTracing, tracing, tracingError } from "../../store/tracing";
import { ConnectionTest } from "../../ui/connection-test";
import { InlineErrorSlot } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { AppBrandTile, BrandMark } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow, StatusDot } from "../../ui/primitives";
import { FormSheet, SheetButton, SheetCard, SheetRow, ToggleSwitch } from "../../ui/settings-parts";

const DELIVERY_REFRESH_MS = 5000;
const FIELD_WIDTH = 280;

const connecting = signal(false);

function ConnectSheet(props: { saved: TracingSettings }) {
  const saved = props.saved;
  const configured = saved.address !== null;
  const service = signal<TracingService>(saved.service);
  const address = signal(saved.address ?? "");
  const publicKey = signal(saved.publicKey ?? "");
  const key = signal("");
  const busy = signal(false);
  const failure = signal("");
  const draft = (): TracingDraft => ({ service: service(), address: address(), publicKey: publicKey(), key: key() });
  const langfuse = () => service() === "langfuse";
  const close = () => connecting.set(false);
  const store = async (body: TracingUpdateBody, done: string) => {
    failure.set("");
    busy.set(true);
    const problem = await saveTracing(body);
    busy.set(false);
    if (problem) {
      failure.set(problem);
      return;
    }
    close();
    showToast(done, { tone: "ok" });
  };
  const remove = async () => {
    const answer = await AlertDialog.show({
      title: t("tracing.removeTitle", { label: serviceLabel(saved.service) }),
      description: t("tracing.removeDesc"),
      actions: [
        { id: "cancel", label: t("webSearch.cancel"), role: "cancel" },
        { id: "remove", label: t("webSearch.remove"), role: "destructive" },
      ],
    });
    if (answer.action === "remove") await store({ connection: null }, t("webSearch.removed", { label: serviceLabel(saved.service) }));
  };
  const choose = (next: TracingService) => {
    if (next === service()) return;
    const back = next === saved.service;
    service.set(next);
    address.set(back ? (saved.address ?? "") : "");
    key.set("");
  };
  const addressHint = () => {
    if (isLoopback(address())) return t("tracing.address.loopback");
    return langfuse() ? t("tracing.address.langfuseHint") : t("tracing.address.otherHint");
  };
  const keyHint = () => {
    if (keepsSavedKey(draft(), saved)) return langfuse() ? t("webSearch.apiKeySaved") : t("tracing.headers.saved", { names: saved.headerNames.join(t("tracing.listSep")) });
    return langfuse() ? t("webSearch.encryptedHint") : t("tracing.headers.hint");
  };
  return (
    <FormSheet
      testID="tracing-sheet"
      open
      width={520}
      closeOnBackdropPress
      icon={<AppBrandTile slug={serviceMark(service())} size={28} />}
      title={configured ? serviceLabel(service()) : t("tracing.connectTitle")}
      confirm={t("webSearch.save")}
      busy={busy()}
      disabled={!isComplete(draft(), saved) || !isChanged(draft(), saved)}
      onConfirm={() => void store({ connection: connectionOf(draft()) }, t("webSearch.saved", { label: serviceLabel(service()) }))}
      onClose={close}
      footer={configured ? <SheetButton testID="tracing-remove" label={t("webSearch.removeEllipsis")} disabled={busy()} onPress={() => void remove()} /> : undefined}
    >
      <View class="gap-3">
        <SheetCard>
          <SheetRow label={t("tracing.service")}>
            <PopUpButton
              testID="tracing-service"
              accessibilityLabel={t("tracing.service")}
              look="field"
              icon={<BrandMark vendor={serviceMark(service())} size={14} />}
              value={serviceLabel(service())}
              items={() => TRACING_SERVICES.map((id) => ({ label: serviceLabel(id), checked: service() === id, onSelect: () => choose(id) }))}
            />
          </SheetRow>
          <SheetRow label={t("webSearch.serverUrl")} hint={addressHint()}>
            <Input
              testID="tracing-address"
              accessibilityLabel={t("webSearch.serverUrl")}
              autoFocus={!configured}
              value={address()}
              onChange={(e) => address.set(e.value)}
              placeholder={langfuse() ? "https://cloud.langfuse.com" : "https://otlp.example.com"}
              class={SHEET_INPUT}
              style={{ width: FIELD_WIDTH }}
            />
          </SheetRow>
          <If when={langfuse()}>
            <SheetRow label={t("tracing.publicKey")}>
              <Input
                testID="tracing-public-key"
                accessibilityLabel={t("tracing.publicKey")}
                value={publicKey()}
                onChange={(e) => publicKey.set(e.value)}
                placeholder="pk-lf-…"
                class={SHEET_INPUT}
                style={{ width: FIELD_WIDTH }}
              />
            </SheetRow>
          </If>
          <SheetRow label={langfuse() ? t("tracing.secretKey") : t("tracing.headers")} hint={keyHint()}>
            <Input
              testID="tracing-key"
              accessibilityLabel={langfuse() ? t("tracing.secretKey") : t("tracing.headers")}
              masked
              value={key()}
              onChange={(e) => key.set(e.value)}
              placeholder={keepsSavedKey(draft(), saved) ? t("webSearch.replacePlaceholder") : langfuse() ? "sk-lf-…" : "x-api-key=…"}
              class={SHEET_INPUT}
              style={{ width: FIELD_WIDTH }}
            />
          </SheetRow>
          <SheetRow label={t("webSearch.connectionLabel")} hint={t("tracing.test.hint")}>
            <ConnectionTest testID="tracing-test" subject={JSON.stringify(draft())} disabled={!isComplete(draft(), saved)} run={() => checkTracing(connectionOf(draft()))} />
          </SheetRow>
        </SheetCard>
        <InlineErrorSlot testID="tracing-save-error" message={failure().length > 0 ? t("webSearch.saveError") : null} detail={failure() || undefined} />
      </View>
    </FormSheet>
  );
}

function Delivery(props: { settings: TracingSettings }) {
  const last = () => props.settings.lastDelivery;
  return (
    <SettingsRow
      label={t("tracing.delivery")}
      problem={last()?.error ? t("tracing.delivery.failed", { error: last()?.error ?? "" }) : null}
      description={last() ? t("tracing.delivery.arrived") : t("tracing.delivery.none")}
    >
      <If when={last()}>
        {(sent) => (
          <View testID="tracing-delivery" class="flex-row items-center gap-1.5">
            <StatusDot tone={sent().error ? "error" : "running"} size={6} />
            <Text class="text-[12px] text-muted-foreground">{formatRelativeAge(sent().at)}</Text>
          </View>
        )}
      </If>
    </SettingsRow>
  );
}

function Connected(props: { settings: TracingSettings }) {
  const settings = () => props.settings;
  const configured = () => settings().address !== null;
  const locked = () => settings().managedByEnvironment;
  const turn = async (enabled: boolean) => {
    const problem = await saveTracing({ enabled });
    if (problem) showToast(t("tracing.switchError", { error: problem }), { tone: "error" });
  };
  const switchHint = () => {
    if (locked()) return t("tracing.switch.locked");
    return configured() ? t("tracing.switch.hint") : t("tracing.switch.first");
  };
  return (
    <SettingsGroup>
      <SettingsRow
        label={configured() ? serviceLabel(settings().service) : t("tracing.none")}
        description={settings().address ?? t("tracing.none.desc")}
        iconBadge={<AppBrandTile slug={serviceMark(settings().service)} size={28} />}
      >
        <If when={settings().service === "langfuse" && isWebAddress(settings().address ?? "")}>
          <MacButton testID="tracing-open" label={t("tracing.open")} onPress={() => void openUrl(settings().address ?? "")} />
        </If>
        <If when={!locked()}>
          <MacButton testID="tracing-connect" label={configured() ? t("webSearch.manage") : t("tracing.connect")} onPress={() => connecting.set(true)} />
        </If>
      </SettingsRow>
      <SettingsRow label={t("tracing.switch")} description={switchHint()}>
        <ToggleSwitch testID="tracing-enabled" accessibilityLabel={t("tracing.switch")} checked={settings().enabled} disabled={locked() || !configured()} onChange={(next) => void turn(next)} />
      </SettingsRow>
      <If when={settings().enabled}>
        <Delivery settings={settings()} />
      </If>
    </SettingsGroup>
  );
}

export function TracingSection() {
  const refresh = setInterval(() => {
    if (tracing()?.enabled) void loadTracing();
  }, DELIVERY_REFRESH_MS);
  cleanup(() => {
    clearInterval(refresh);
    connecting.set(false);
  });
  return (
    <View testID="tracing-section">
      <InlineErrorSlot
        testID="tracing-load-error"
        message={!tracing() && tracingError().length > 0 ? t("tracing.loadError") : null}
        detail={tracingError() || undefined}
        onRetry={() => void loadTracing()}
        class="pb-4"
      />
      <View class="gap-4">
      <If when={!tracing() && tracingError().length === 0}>
        <SettingsGroup>
          <SkeletonRows inGroup count={2} label={t("tracing.loading")} />
        </SettingsGroup>
      </If>
      <If when={tracing()}>
        {(settings) => (
          <>
            <Connected settings={settings()} />
            <SettingsGroup title={t("tracing.contents")}>
              <SettingsRow label={t("tracing.contents.talk")} description={t("tracing.contents.talkDesc")}>
                <Text class="text-[12px] text-muted-foreground">{t("tracing.contents.sent")}</Text>
              </SettingsRow>
              <SettingsRow label={t("tracing.contents.usage")} description={t("tracing.contents.usageDesc")}>
                <Text class="text-[12px] text-muted-foreground">{t("tracing.contents.sent")}</Text>
              </SettingsRow>
              <SettingsRow label={t("tracing.contents.secrets")} description={t("tracing.contents.secretsDesc")}>
                <Text class="text-[12px] text-muted-foreground">{t("tracing.contents.removed")}</Text>
              </SettingsRow>
            </SettingsGroup>
          </>
        )}
      </If>
      <Each of={connecting() && tracing() ? [tracing()!] : []} key={() => "sheet"}>
        {(settings) => <ConnectSheet saved={settings()} />}
      </Each>
      </View>
    </View>
  );
}
