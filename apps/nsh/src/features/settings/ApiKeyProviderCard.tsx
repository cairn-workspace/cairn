import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import {
  defaultAuthHeaderForProvider,
  type ProviderApi,
} from "../../../../../packages/shared/src/models/provider-preset-meta";
import type { CairnProvider } from "../../api/types";
import { t } from "../../i18n";
import {
  deleteProviderFromSettings,
  updateProviderFromSettings,
} from "../../store/app-store";
import { ClippedText } from "../../ui/clipped-text";
import { useFallibleAction } from "../../ui/fallible-action";
import { SHEET_INPUT } from "../../ui/fields";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { MacButton, SegmentedControl, SettingsGroup, SettingsRow, Tag } from "../../ui/primitives";
import { FormSheet, SheetCard, SheetRow, ToggleSwitch } from "../../ui/settings-parts";

const PROTOCOL_OPTIONS: readonly { id: ProviderApi; label: string }[] = [
  { id: "openai-completions", label: "OpenAI" },
  { id: "openai-responses", label: "Responses" },
  { id: "anthropic-messages", label: "Anthropic" },
];

function protocolLabel(api?: string): string {
  if (api === "anthropic-messages") return "Anthropic";
  if (api === "openai-responses") return "Responses";
  return "OpenAI";
}

function parseModelsInput(raw: string): Array<{ id: string; name: string }> {
  return raw
    .split(/[\n,]/)
    .map((part) => part.trim())
    .filter((id) => id.length > 0)
    .map((id) => ({ id, name: id }));
}

export function ApiKeyProviderCard(props: {
  provider: CairnProvider;
  onDeleted?: () => void;
}) {
  const editOpen = signal(false);
  const deleteOpen = signal(false);

  const label = signal("");
  const apiKey = signal("");
  const baseUrl = signal("");
  const api = signal<ProviderApi>("openai-completions");
  const authHeader = signal(true);
  const modelsText = signal("");

  const saveAction = useFallibleAction({ resetOn: () => editOpen() });
  const deleteAction = useFallibleAction({ resetOn: () => deleteOpen() });

  const providerKey = () => props.provider.providerId ?? props.provider.id ?? "provider";
  const recordId = () => props.provider.id ?? "";

  const resolvedAuthHeader = () =>
    typeof props.provider.authHeader === "boolean"
      ? props.provider.authHeader
      : defaultAuthHeaderForProvider(providerKey(), (props.provider.api ?? "openai-completions") as ProviderApi);

  const openEdit = () => {
    const p = props.provider;
    const key = providerKey();
    label.set(p.label ?? key);
    apiKey.set("");
    baseUrl.set(p.baseUrl ?? "");
    const nextApi = (p.api ?? "openai-completions") as ProviderApi;
    api.set(nextApi);
    authHeader.set(
      typeof p.authHeader === "boolean"
        ? p.authHeader
        : defaultAuthHeaderForProvider(key, nextApi),
    );
    modelsText.set((p.models ?? []).map((m) => m.id).join(", "));
    saveAction.clearError();
    editOpen.set(true);
  };

  const openDelete = () => {
    deleteAction.clearError();
    deleteOpen.set(true);
  };

  const submitEdit = async () => {
    const id = recordId();
    const trimmedUrl = baseUrl().trim();
    const trimmedLabel = label().trim();
    if (!id || !trimmedUrl) return;
    const trimmedKey = apiKey().trim();
    const parsedModels = parseModelsInput(modelsText());
    const ok = await saveAction.run(
      async () => {
        const res = await updateProviderFromSettings(id, {
          label: trimmedLabel || providerKey(),
          baseUrl: trimmedUrl,
          api: api(),
          authHeader: authHeader(),
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          ...(parsedModels.length > 0 ? { models: parsedModels } : {}),
        });
        return res.ok ? { ok: true } : { ok: false, error: res.error ?? t("models.apiKeyProvider.saveFailed") };
      },
      { fallbackError: t("models.apiKeyProvider.saveFailed") },
    );
    if (ok) editOpen.set(false);
  };

  const submitDelete = async () => {
    const id = recordId();
    if (!id) return;
    const ok = await deleteAction.run(
      async () => {
        const res = await deleteProviderFromSettings(id);
        return res.ok ? { ok: true } : { ok: false, error: res.error ?? t("models.apiKeyProvider.deleteFailed") };
      },
      { fallbackError: t("models.apiKeyProvider.deleteFailed") },
    );
    if (ok) {
      deleteOpen.set(false);
      props.onDeleted?.();
    }
  };

  const keyDisplay = () => props.provider.apiKeyMask || t("models.apiKeyProvider.keyUnset");

  return (
    <View testID={`api-key-provider-card-${providerKey()}`} class="gap-1.5">
      <View class="flex-row items-center justify-between px-3.5">
        <Text class="text-[13px] font-medium text-foreground">
          {t("models.apiKeyProvider.title")}
        </Text>
        <View class="flex-row items-center gap-1.5">
          <MacButton
            testID={`api-key-provider-edit-${providerKey()}`}
            label={t("models.apiKeyProvider.edit")}
            onPress={openEdit}
          />
          <MacButton
            testID={`api-key-provider-delete-${providerKey()}`}
            label={t("models.apiKeyProvider.delete")}
            onPress={openDelete}
          />
        </View>
      </View>
      <SettingsGroup>
        <SettingsRow label={t("models.apiKeyProvider.keyLabel")}>
          <View class="flex-row items-center gap-1.5">
            <Text
              testID={`api-key-provider-mask-${providerKey()}`}
              class="text-[12px] text-muted-foreground"
              style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
            >
              {keyDisplay()}
            </Text>
            <Tag
              label={
                resolvedAuthHeader()
                  ? t("models.apiKeyProvider.authHeaderBearer")
                  : t("models.apiKeyProvider.authHeaderXApiKey")
              }
            />
          </View>
        </SettingsRow>
        <SettingsRow label={t("models.apiKeyProvider.baseUrlLabel")}>
          <View class="min-w-0 max-w-[260px] flex-row items-center gap-1.5">
            <ClippedText
              testID={`api-key-provider-url-${providerKey()}`}
              text={props.provider.baseUrl || "—"}
              class="text-[12px] text-muted-foreground"
            />
            <Tag label={protocolLabel(props.provider.api)} />
          </View>
        </SettingsRow>
      </SettingsGroup>

      <FormSheet
        testID="api-key-provider-edit-sheet"
        open={editOpen()}
        title={t("models.apiKeyProvider.editTitle")}
        width={480}
        confirm={t("models.apiKeyProvider.save")}
        busy={saveAction.pending()}
        disabled={baseUrl().trim().length === 0}
        error={saveAction.error()}
        onDismissError={() => saveAction.clearError()}
        onRetryError={() => void submitEdit()}
        onConfirm={() => void submitEdit()}
        onClose={() => editOpen.set(false)}
      >
        <SheetCard>
          <SheetRow label={t("models.apiKeyProvider.labelField")}>
            <Input
              {...LITERAL_TEXT}
              testID="api-key-provider-edit-label"
              value={label()}
              onChange={(e) => label.set(e.value)}
              class={`${SHEET_INPUT} w-[240px]`}
            />
          </SheetRow>
          <SheetRow label={t("models.apiKeyProvider.keyLabel")}>
            <Input
              {...LITERAL_TEXT}
              testID="api-key-provider-edit-key"
              value={apiKey()}
              onChange={(e) => apiKey.set(e.value)}
              masked
              placeholder={t("models.apiKeyProvider.apiKeyPlaceholder")}
              class={`${SHEET_INPUT} w-[240px]`}
            />
          </SheetRow>
          <SheetRow label={t("models.apiKeyProvider.baseUrlLabel")}>
            <Input
              {...LITERAL_TEXT}
              testID="api-key-provider-edit-url"
              value={baseUrl()}
              onChange={(e) => baseUrl.set(e.value)}
              class={`${SHEET_INPUT} w-[240px]`}
            />
          </SheetRow>
          <SheetRow label={t("models.apiKeyProvider.protocolLabel")}>
            <SegmentedControl
              testIDPrefix="api-key-provider-edit-api"
              value={api()}
              options={PROTOCOL_OPTIONS}
              onChange={(next) => {
                const nextApi = next as ProviderApi;
                api.set(nextApi);
                authHeader.set(nextApi !== "anthropic-messages");
              }}
            />
          </SheetRow>
          <SheetRow
            label={t("models.apiKeyProvider.authHeaderLabel")}
            hint={t("models.apiKeyProvider.authHeaderHint")}
          >
            <ToggleSwitch
              testID="api-key-provider-edit-auth-header"
              checked={authHeader()}
              accessibilityLabel={t("models.apiKeyProvider.authHeaderLabel")}
              onChange={(next) => authHeader.set(next)}
            />
          </SheetRow>
          <SheetRow
            label={t("models.apiKeyProvider.modelsLabel")}
            hint={t("models.apiKeyProvider.modelsHint")}
          >
            <Input
              {...LITERAL_TEXT}
              testID="api-key-provider-edit-models"
              value={modelsText()}
              onChange={(e) => modelsText.set(e.value)}
              class={`${SHEET_INPUT} w-[240px]`}
            />
          </SheetRow>
        </SheetCard>
      </FormSheet>

      <FormSheet
        testID="api-key-provider-delete-sheet"
        open={deleteOpen()}
        title={t("models.apiKeyProvider.deleteTitle", { label: props.provider.label || providerKey() })}
        width={420}
        confirm={t("models.apiKeyProvider.deleteConfirm")}
        busy={deleteAction.pending()}
        error={deleteAction.error()}
        onDismissError={() => deleteAction.clearError()}
        onRetryError={() => void submitDelete()}
        onConfirm={() => void submitDelete()}
        onClose={() => deleteOpen.set(false)}
      >
        <Text class="text-[13px] leading-[19px] text-muted-foreground">
          {t("models.apiKeyProvider.deleteBody")}
        </Text>
      </FormSheet>
    </View>
  );
}
