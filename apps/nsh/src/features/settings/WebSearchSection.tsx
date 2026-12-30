import { LITERAL_TEXT } from "../../ui/literal-text";
import { fieldWidth } from "../../lib/phone";
import { cleanup, colorScheme, openUrl, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { WEB_SEARCH_PROVIDER_META } from "../../../../../packages/shared/src/tools/web-search";
import type { WebProvider, WebSearchProviderStatus } from "../../api/web-search";
import { t, type I18nKey } from "../../i18n";
import { showToast } from "../../lib/toast";
import { chosenRoute, routeChoices, routeLine, searchOrder } from "../../lib/web-search";
import { checkSearchEngine, loadWebSearch, saveWebSearch, webSearch, webSearchError } from "../../store/web-search";
import { ConnectionTest } from "../../ui/connection-test";
import { InlineErrorSlot } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { Icon, Mark } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { CONTROL_FILL, MacButton, PopUpButton, SettingsGroup, SettingsRow, StatusDot } from "../../ui/primitives";
import { SEARCH_ENGINE_MARKS } from "../../ui/search-engine-marks";
import { FormSheet, SheetButton, SheetCard, SheetRow, ToggleSwitch } from "../../ui/settings-parts";

const DETAIL_KEYS: Record<WebProvider, I18nKey> = {
  tavily: "webSearch.desc.tavily",
  brave: "webSearch.desc.brave",
  exa: "webSearch.desc.exa",
  perplexity: "webSearch.desc.perplexity",
  serper: "webSearch.desc.serper",
  firecrawl: "webSearch.desc.firecrawl",
  bocha: "webSearch.desc.bocha",
  jina: "webSearch.desc.jina",
  searxng: "webSearch.desc.searxng",
};

const editing = signal<WebSearchProviderStatus | null>(null);

export function EngineIconBadge(props: { id: string }) {
  const src = () => {
    const entry = SEARCH_ENGINE_MARKS[props.id];
    if (!entry) return "";
    return colorScheme() === "dark" ? entry.dark : entry.light;
  };
  return (
    <View
      style={{ borderCurve: "continuous" }}
      class="h-7 w-7 shrink-0 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background"
    >
      <Mark src={src()} style={{ width: 17, height: 17 }} />
    </View>
  );
}

export function KeyPageButton(props: { engine: WebProvider }) {
  const { label, keyPage } = WEB_SEARCH_PROVIDER_META[props.engine];
  return (
    <If when={keyPage}>
      {(page) => (
        <Button
          testID="open-key-page"
          onPress={() => void openUrl(page())}
          class={`h-[30px] shrink-0 flex-row items-center gap-1.5 rounded-full pl-3.5 pr-3 ${CONTROL_FILL}`}
        >
          <Text class="text-[13px] text-foreground">{t("webSearch.copyAt", { label })}</Text>
          <Icon name="external-link" size={12} tone="muted" />
        </Button>
      )}
    </If>
  );
}

function engineStanding(engine: WebSearchProviderStatus): { label: string; on: boolean } {
  if (!engine.configured) return { label: t("webSearch.status.unconfigured"), on: false };
  return engine.enabled ? { label: t("webSearch.status.configured"), on: true } : { label: t("webSearch.status.disabled"), on: false };
}

function EngineSheet(props: { engine: WebSearchProviderStatus }) {
  const engine = props.engine;
  const key = signal("");
  const address = signal(engine.baseUrl ?? "");
  const enabled = signal(engine.enabled);
  const busy = signal(false);
  const failure = signal("");
  const typedKey = () => key().trim();
  const typedAddress = () => address().trim();
  const complete = () => (engine.requiresBaseUrl ? typedAddress().length > 0 : engine.hasApiKey || typedKey().length > 0);
  const changed = () =>
    typedKey().length > 0 || (engine.requiresBaseUrl && typedAddress() !== (engine.baseUrl ?? "")) || (engine.configured && enabled() !== engine.enabled);
  const close = () => editing.set(null);
  const typed = () => ({
    ...(typedKey() ? { apiKey: typedKey() } : {}),
    ...(engine.requiresBaseUrl ? { baseUrl: typedAddress() } : {}),
  });
  const store = async (body: Parameters<typeof saveWebSearch>[0], done: string) => {
    failure.set("");
    busy.set(true);
    const problem = await saveWebSearch(body);
    busy.set(false);
    if (problem) {
      failure.set(problem);
      return;
    }
    close();
    showToast(done, { tone: "ok" });
  };
  const save = () => store({ engines: { [engine.provider]: { enabled: engine.configured ? enabled() : true, ...typed() } } }, t("webSearch.saved", { label: engine.label }));
  const remove = async () => {
    const answer = await AlertDialog.show({
      title: t("webSearch.removeTitle", { label: engine.label }),
      description: engine.hasApiKey ? t("webSearch.removeKeyDesc") : t("webSearch.removeUrlDesc"),
      actions: [
        { id: "cancel", label: t("webSearch.cancel"), role: "cancel" },
        { id: "remove", label: t("webSearch.remove"), role: "destructive" },
      ],
    });
    if (answer.action !== "remove") return;
    await store(
      {
        ...(webSearch()?.primaryProvider === engine.provider ? { primaryProvider: null } : {}),
        engines: { [engine.provider]: { clearApiKey: true, ...(engine.requiresBaseUrl ? { baseUrl: null } : {}) } },
      },
      t("webSearch.removed", { label: engine.label }),
    );
  };
  return (
    <FormSheet
      testID="web-search-sheet"
      open
      width={480}
      closeOnBackdropPress
      icon={<EngineIconBadge id={engine.provider} />}
      title={engine.label}
      confirm={t("webSearch.save")}
      busy={busy()}
      disabled={!complete() || !changed()}
      onConfirm={() => void save()}
      onClose={close}
      footer={engine.configured || engine.hasApiKey ? <SheetButton testID="web-search-remove" label={t("webSearch.removeEllipsis")} disabled={busy()} onPress={() => void remove()} /> : <KeyPageButton engine={engine.provider} />}
    >
      <View class="gap-3">
        <SheetCard>
          <If when={engine.requiresBaseUrl}>
            <SheetRow label={t("webSearch.serverUrl")}>
              <Input
                {...LITERAL_TEXT} testID="web-search-endpoint-input"
                accessibilityLabel={t("webSearch.serverUrl")}
                autoFocus
                value={address()}
                onChange={(e) => address.set(e.value)}
                placeholder="https://search.example.com"
                class={SHEET_INPUT}
                style={{ width: fieldWidth(260) }}
              />
            </SheetRow>
          </If>
          <SheetRow
            label={engine.requiresApiKey ? t("webSearch.apiKey") : t("webSearch.token")}
            hint={engine.hasApiKey ? (engine.requiresApiKey ? t("webSearch.apiKeySaved") : t("webSearch.tokenSaved")) : engine.requiresApiKey ? t("webSearch.encryptedHint") : t("webSearch.optionalHint")}
          >
            <Input
              {...LITERAL_TEXT} testID="web-search-key-input"
              accessibilityLabel={engine.requiresApiKey ? t("webSearch.apiKey") : t("webSearch.token")}
              autoFocus={!engine.requiresBaseUrl}
              masked
              value={key()}
              onChange={(e) => key.set(e.value)}
              placeholder={engine.hasApiKey ? t("webSearch.replacePlaceholder") : ""}
              class={SHEET_INPUT}
              style={{ width: fieldWidth(260) }}
            />
          </SheetRow>
          <If when={engine.configured}>
            <SheetRow label={t("webSearch.enabledLabel")} hint={t("webSearch.enabledHint")}>
              <ToggleSwitch testID="web-search-enabled" accessibilityLabel={t("webSearch.enabledLabel")} checked={enabled()} onChange={(next) => enabled.set(next)} />
            </SheetRow>
          </If>
          <SheetRow label={t("webSearch.connectionLabel")} hint={t("webSearch.connectionHint")}>
            <ConnectionTest testID="web-search-test" subject={`${typedKey()} ${typedAddress()}`} disabled={!complete()} run={() => checkSearchEngine(engine, typed())} />
          </SheetRow>
        </SheetCard>
        <InlineErrorSlot testID="web-search-save-error" message={failure().length > 0 ? t("webSearch.saveError") : null} detail={failure() || undefined} />
      </View>
    </FormSheet>
  );
}

export function WebSearchSection() {
  cleanup(() => editing.set(null));
  const choose = async (provider: WebProvider | null) => {
    const problem = await saveWebSearch({ primaryProvider: provider });
    if (problem) showToast(t("webSearch.orderError", { error: problem }), { tone: "error" });
  };
  return (
    <View testID="web-search-section">
      <InlineErrorSlot
        testID="web-search-load-error"
        message={!webSearch() && webSearchError().length > 0 ? t("webSearch.loadError") : null}
        detail={webSearchError() || undefined}
        onRetry={() => void loadWebSearch()}
        class="pb-4"
      />
      <View class="gap-4">
      <If when={!webSearch() && webSearchError().length === 0}>
        <SettingsGroup title={t("webSearch.enginesGroup")}>
          <SkeletonRows inGroup count={6} label={t("webSearch.loading")} />
        </SettingsGroup>
      </If>
      <If when={webSearch()}>
        {(config) => (
          <>
            <SettingsGroup title={t("webSearch.defaultGroup")}>
              <SettingsRow label={t("webSearch.preferredLabel")} description={routeLine(config())}>
                <PopUpButton
                  testID="web-search-routing"
                  accessibilityLabel={t("webSearch.preferredLabel")}
                  value={searchOrder(config()).length > 0 ? chosenRoute(config()).label : t("webSearch.status.unconfigured")}
                  disabled={searchOrder(config()).length === 0}
                  items={() =>
                    routeChoices(config()).map((choice) => ({
                      label: choice.label,
                      checked: chosenRoute(config()).provider === choice.provider,
                      onSelect: () => void choose(choice.provider),
                    }))
                  }
                />
              </SettingsRow>
            </SettingsGroup>
            <SettingsGroup title={t("webSearch.enginesGroup")}>
              <Each of={config().providers} key={(engine) => engine.provider}>
                {(engine) => (
                  <SettingsRow label={engine().label} description={t(DETAIL_KEYS[engine().provider])} iconBadge={<EngineIconBadge id={engine().provider} />}>
                    <View class="flex-row items-center gap-2.5">
                      <View class="flex-row items-center gap-1.5">
                        <StatusDot tone={engineStanding(engine()).on ? "running" : "neutral"} size={6} />
                        <Text class="text-[12px] text-muted-foreground">{engineStanding(engine()).label}</Text>
                      </View>
                      <MacButton
                        testID={`web-search-config-${engine().provider}`}
                        label={engine().configured ? t("webSearch.manage") : t("webSearch.configure")}
                        accessibilityLabel={`${engine().configured ? t("webSearch.manageAction") : t("webSearch.configureAction")} ${engine().label}`}
                        onPress={() => editing.set(engine())}
                      />
                    </View>
                  </SettingsRow>
                )}
              </Each>
            </SettingsGroup>
          </>
        )}
      </If>
      <Each of={editing() ? [editing()!] : []} key={(engine) => engine.provider}>
        {(engine) => <EngineSheet engine={engine()} />}
      </Each>
      </View>
    </View>
  );
}
