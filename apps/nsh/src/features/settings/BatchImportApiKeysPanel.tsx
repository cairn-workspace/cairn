import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type {
  BatchImportApiKeyItem,
  BatchImportApiKeysRequest,
  BatchImportApiKeysResponse,
} from "../../../../../packages/shared/src/models/api-key-batch";
import { t } from "../../i18n";
import {
  batchInvalidReasonKey,
  batchResultTone,
  batchStatusLabelKey,
  summarizeBatchPreview,
} from "../../lib/api-key-batch-preview";
import { batchImportProvidersFromOnboarding } from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { type FallibleOutcome, useFallibleAction } from "../../ui/fallible-action";
import { InlineActionFeedback } from "../../ui/feedback";
import { SHEET_TEXTAREA } from "../../ui/fields";
import { SourceMark } from "../../ui/icons";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { MacButton, StatusBadge, Tag } from "../../ui/primitives";
import { ToggleSwitch } from "../../ui/settings-parts";

export interface BatchFooterAction {
  testID: string;
  label: string;
  busy?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

export interface BatchImportState {
  rawText: () => string;
  setRawText: (value: string) => void;
  validate: () => boolean;
  setValidate: (value: boolean) => void;
  pending: () => boolean;
  error: () => string | null;
  retry: () => void;
  dismissError: () => void;
  result: () => BatchImportApiKeysResponse | null;
  reset: () => void;
  footer: () => { hint: string; primary: BatchFooterAction };
}

export function createBatchImportState(options: {
  onDone: (providerId?: string) => void;
  onImport?: (input: BatchImportApiKeysRequest) => Promise<FallibleOutcome<BatchImportApiKeysResponse>>;
}): BatchImportState {
  const rawText = signal("");
  const validate = signal(true);
  const result = signal<BatchImportApiKeysResponse | null>(null);
  const action = useFallibleAction();
  const importer = options.onImport ?? batchImportProvidersFromOnboarding;

  const setRawText = (value: string) => {
    rawText.set(value);
    if (result() !== null) result.set(null);
    if (action.error() !== null) action.clearError();
  };

  const reset = () => {
    rawText.set("");
    result.set(null);
    action.clearError();
    action.clearSuccess();
  };

  const submit = async () => {
    const text = rawText();
    if (text.trim().length === 0) return;
    await action.run(
      async () => {
        const outcome = await importer({ rawText: text, validate: validate() });
        if (!outcome.ok) return outcome;
        if (outcome.value) result.set(outcome.value);
        return outcome;
      },
      { fallbackError: t("storeModels.saveFailed", { message: "" }) },
    );
  };

  const finish = () => {
    const firstAdded = result()?.items.find((item) => item.status === "added")?.providerId ?? undefined;
    options.onDone(firstAdded);
  };

  const footer = () => {
    const currentResult = result();
    if (currentResult) {
      return {
        hint: t("providerChoices.batch.resultSummary", {
          added: currentResult.summary.added,
          duplicate: currentResult.summary.duplicate,
          invalid: currentResult.summary.invalid,
        }),
        primary: {
          testID: "provider-batch-done",
          label: t("providerChoices.batch.done"),
          busy: false,
          disabled: false,
          onPress: finish,
        },
      };
    }
    const preview = summarizeBatchPreview(rawText());
    return {
      hint: t("providerChoices.batch.footerHint"),
      primary: {
        testID: "provider-batch-submit",
        label:
          preview.ready > 0
            ? t("providerChoices.batch.submitCount", { count: preview.ready })
            : t("providerChoices.batch.submit"),
        busy: action.pending(),
        disabled: action.pending() || rawText().trim().length === 0,
        onPress: () => void submit(),
      },
    };
  };

  return {
    rawText: () => rawText(),
    setRawText,
    validate: () => validate(),
    setValidate: (value: boolean) => {
      if (!action.pending()) validate.set(value);
    },
    pending: action.pending,
    error: action.error,
    retry: () => void submit(),
    dismissError: action.clearError,
    result: () => result(),
    reset,
    footer,
  };
}

function ResultRow(props: { item: BatchImportApiKeyItem }) {
  return (
    <View
      testID={`provider-batch-result-${props.item.line}`}
      class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-hairline/70 py-1.5 last:border-b-0"
    >
      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
        <Text class="shrink-0 text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          #{props.item.line}
        </Text>
        <If when={props.item.vendor}>
          {(vendor) => <SourceMark provider={vendor()} size={13} />}
        </If>
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="min-w-0 flex-row items-center gap-1.5">
            <Text class="text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {props.item.label ?? t("providerChoices.batch.unknownVendor")}
            </Text>
            <If when={props.item.envKey}>
              {(envKey) => <Tag label={envKey()} />}
            </If>
          </View>
          <If when={props.item.reason}>
            {(reason) => (
              <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {reason()}
              </Text>
            )}
          </If>
        </View>
      </View>
      <StatusBadge label={t(batchStatusLabelKey(props.item.status))} tone={batchResultTone(props.item.status)} />
    </View>
  );
}

export function BatchImportApiKeysBody(props: { state: BatchImportState }) {
  const preview = () => summarizeBatchPreview(props.state.rawText());

  return (
    <View testID="provider-batch-panel" class="gap-2.5">
      <If when={!props.state.result()}>
        <View class="gap-2.5">
          <Input
            {...LITERAL_TEXT}
            testID="provider-batch-input"
            multiline
            disabled={props.state.pending()}
            value={props.state.rawText()}
            onChange={(e) => props.state.setRawText(e.value)}
            placeholder={t("providerChoices.batch.placeholder")}
            class={SHEET_TEXTAREA}
            style={{ minHeight: 92 }}
          />
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-[12px] text-muted-foreground">{t("providerChoices.batch.validateLabel")}</Text>
            <ToggleSwitch
              testID="provider-batch-validate"
              accessibilityLabel={t("providerChoices.batch.validateLabel")}
              checked={props.state.validate()}
              disabled={props.state.pending()}
              onChange={props.state.setValidate}
            />
          </View>
          <InlineActionFeedback
            testID="provider-batch-feedback"
            pending={props.state.pending()}
            error={props.state.error()}
            onRetry={props.state.retry}
            onDismiss={props.state.dismissError}
            compact
          />
        </View>
      </If>
      <If when={props.state.result()}>
        {(res) => (
          <View testID="provider-batch-results" class="gap-1.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text testID="provider-batch-result-summary" class="text-[12px] font-medium text-foreground">
                {t("providerChoices.batch.resultSummary", {
                  added: res().summary.added,
                  duplicate: res().summary.duplicate,
                  invalid: res().summary.invalid,
                })}
              </Text>
              <MacButton
                testID="provider-batch-reset"
                label={t("providerChoices.batch.pasteMore")}
                onPress={props.state.reset}
              />
            </View>
            <View
              class="overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-background"
              style={{ borderCurve: "continuous" }}
            >
              <AppScroll fadeEdges={12} style={{ maxHeight: 224 }} contentClass="px-3 py-1">
                <Each of={res().items} key={(item) => `${item.line}-${item.status}-${item.providerId ?? ""}`}>
                  {(item) => <ResultRow item={item()} />}
                </Each>
              </AppScroll>
            </View>
          </View>
        )}
      </If>
      <If when={!props.state.result() && preview().total > 0}>
        <View testID="provider-batch-preview" class="gap-1.5">
          <Text testID="provider-batch-preview-summary" class="text-[12px] text-muted-foreground">
            {t("providerChoices.batch.previewSummary", {
              total: preview().total,
              ready: preview().ready,
              invalid: preview().invalid,
            })}
          </Text>
          <View
            class="overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-background"
            style={{ borderCurve: "continuous" }}
          >
            <AppScroll fadeEdges={12} style={{ maxHeight: 112 }} contentClass="px-3 py-1">
              <Each of={preview().lines} key={(line) => `${line.line}-${line.vendor ?? "unknown"}`}>
                {(line) => (
                  <View
                    testID={`provider-batch-preview-${line().line}`}
                    class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-hairline/70 py-1.5 last:border-b-0"
                  >
                    <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                      <Text class="shrink-0 text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                        #{line().line}
                      </Text>
                      <If when={line().vendor}>
                        {(vendor) => <SourceMark provider={vendor()} size={13} />}
                      </If>
                      <Text class="text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                        {line().label ?? t("providerChoices.batch.unknownVendor")}
                      </Text>
                      <If when={line().envKey}>
                        {(envKey) => <Tag label={envKey()} />}
                      </If>
                    </View>
                    <If when={line().invalidReason}>
                      {(reason) => <StatusBadge label={t(batchInvalidReasonKey(reason()))} tone="error" />}
                    </If>
                    <If when={!line().invalidReason}>
                      <Text class="shrink-0 text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                        {line().maskedKey}
                      </Text>
                    </If>
                  </View>
                )}
              </Each>
            </AppScroll>
          </View>
        </View>
      </If>
    </View>
  );
}
