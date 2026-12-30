import { cleanup, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { isFreeModel, stripFreeModelLabel } from "../../../../../packages/shared/src/models/model-display";
import { t } from "../../i18n";
import {
  mergeKeptFavoriteRows,
  type DisplayedFavoriteRow,
  type ResolvedFavoriteModel,
} from "../../lib/model-settings";
import {
  favoriteModelRows,
  organizingTopModels,
  pickableModelGroups,
  reorderFavoriteModelsResult,
  setOnOrganizeSettled,
  setTopModelsAutoOrganize,
  toggleFavoriteModelResult,
  topModelsAutoOrganize,
  triggerOrganizeFavoriteModels,
  updateFavoriteModelRole,
} from "../../store/app-store";
import { ToggleSwitch } from "../../ui/settings-parts";
import { type DropEdge, ReorderableRow } from "../../ui/drag-reorder";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { NativePressButton } from "../../ui/floating-primitives";
import { Icon, ModelMark } from "../../ui/icons";
import { MacButton, Tag } from "../../ui/primitives";
import { ELEVATION } from "../../ui/surface-tokens";
import { FavoriteStar } from "./FavoriteStar";

function FavoriteModelRow(props: {
  entry: DisplayedFavoriteRow;
  primary: boolean;
  canReorder: boolean;
  last: boolean;
  onStar: () => void;
  onReorder: (draggedId: string, targetId: string, edge: DropEdge) => void;
  onInspectProvider?: (provider: string) => void;
}) {
  const editing = signal(false);
  const noteDraft = signal("");
  const saveAction = useFallibleAction();
  const starRetryAction = useFallibleAction();
  const starError = signal<string | null>(null);

  const isFree = () => props.entry.free === true || isFreeModel(props.entry.modelId, props.entry.label);
  const displayLabel = () => (isFree() ? stripFreeModelLabel(props.entry.label) : props.entry.label);
  const unavailable = () => !props.entry.available;

  const beginEdit = () => {
    if (editing() || !props.entry.starred) return;
    noteDraft.set(props.entry.roleNote ?? "");
    saveAction.clearError();
    saveAction.clearSuccess();
    editing.set(true);
  };

  const cancelEdit = () => {
    if (saveAction.pending()) return;
    saveAction.clearError();
    editing.set(false);
  };

  const commit = async () => {
    const ok = await saveAction.run(async () => {
      const result = await updateFavoriteModelRole(props.entry.provider, props.entry.modelId, {
        roleNote: noteDraft().trim() || null,
      });
      return result.ok ? { ok: true } : { ok: false, error: result.message };
    });
    if (ok) editing.set(false);
  };

  const retryStar = async () => {
    starError.set(null);
    const ok = await starRetryAction.run(
      () => toggleFavoriteModelResult(props.entry.provider, props.entry.modelId),
      { fallbackError: t("storeModels.favNotSaved") },
    );
    if (!ok) starError.set(starRetryAction.error());
  };

  return (
    <ReorderableRow
      group="favorite-models"
      id={props.entry.key}
      disabled={!props.canReorder || !props.entry.starred || editing()}
      indicatorInset={4}
      testID={`favorite-model-row-${props.entry.modelId}`}
      preview={
        <View class={`h-8 flex-row items-center gap-2 rounded-[8px] bg-card px-2.5 ${ELEVATION.floating}`}>
          <ModelMark provider={props.entry.provider} modelId={props.entry.modelId} size={14} />
          <Text class="text-[13px] text-foreground">{displayLabel()}</Text>
        </View>
      }
      onReorder={props.onReorder}
      class={`${props.last ? "" : "border-b-[0.5px] border-hairline"} ${props.entry.starred ? "" : "opacity-50"}`}
    >
      <View class="min-h-[44px] flex-row items-center gap-2 py-1.5">
        <FavoriteStar
          testID={`favorite-group-star-${props.entry.modelId}`}
          model={{ provider: props.entry.provider, modelId: props.entry.modelId, label: props.entry.label }}
          alwaysVisible
          onToggle={props.onStar}
          onError={(err) => starError.set(err)}
        />
        <View class={unavailable() ? "opacity-50" : ""}>
          <ModelMark provider={props.entry.provider} modelId={props.entry.modelId} size={15} />
        </View>
        <Text
          testID={`favorite-model-label-${props.entry.modelId}`}
          class={`min-w-0 shrink text-[13px] font-medium ${unavailable() ? "text-muted-foreground" : "text-foreground"}`}
          style={{ numberOfLines: 1 }}
        >
          {displayLabel()}
        </Text>
        <If when={isFree()}>
          <Tag testID={`favorite-free-badge-${props.entry.modelId}`} label="Free" />
        </If>
        <If when={props.primary && props.entry.starred}>
          <Tag testID={`favorite-primary-badge-${props.entry.modelId}`} label={t("models.favoritePrimary")} />
        </If>
        <View class="min-w-0 flex-1 flex-row items-center justify-end gap-1.5">
          <If when={unavailable()}>
            <If
              when={Boolean(props.onInspectProvider)}
              else={
                <Tag testID={`favorite-model-unavailable-${props.entry.modelId}`} label={t("models.unavailable")} />
              }
            >
              <NativePressButton
                testID={`favorite-model-unavailable-${props.entry.modelId}`}
                accessibilityLabel={t("models.unavailable")}
                onPressDown={() => props.onInspectProvider?.(props.entry.provider)}
                class="shrink-0 rounded-[5px]"
              >
                <Tag label={t("models.unavailable")} />
              </NativePressButton>
            </If>
          </If>
          <If when={!editing()}>
            <If when={saveAction.succeeded()}>
              <Text testID={`favorite-role-saved-${props.entry.modelId}`} class="shrink-0 text-[11px] text-status-running">
                {t("models.roleSaved")}
              </Text>
            </If>
            <If when={props.entry.starred}>
              <NativePressButton
                testID={`favorite-model-note-${props.entry.modelId}`}
                accessibilityLabel={t("models.roleEdit")}
                onPressDown={beginEdit}
                class="max-w-[240px] shrink rounded-[6px] px-1.5 py-[2px]"
              >
                <Text
                  class={`text-[12px] leading-[16px] ${props.entry.roleNote ? "text-muted-foreground" : "text-muted-foreground/60"}`}
                  style={{ numberOfLines: 1 }}
                >
                  {props.entry.roleNote ?? t("models.roleNoteEmpty")}
                </Text>
              </NativePressButton>
            </If>
          </If>
          <If when={editing()}>
            <View testID={`favorite-role-editor-${props.entry.modelId}`} class="flex-row items-center gap-1.5">
              <Input
                testID={`favorite-role-note-input-${props.entry.modelId}`}
                accessibilityLabel={t("models.roleNoteLabel")}
                autoFocus
                disabled={saveAction.pending()}
                value={noteDraft()}
                onChange={(e) => noteDraft.set(e.value)}
                onSubmit={() => void commit()}
                placeholder={t("models.roleNotePlaceholder")}
                class={`${SHEET_INPUT} w-[156px]`}
              />
              <MacButton
                testID={`favorite-role-cancel-${props.entry.modelId}`}
                label={t("models.roleCancel")}
                disabled={saveAction.pending()}
                onPress={cancelEdit}
              />
              <MacButton
                testID={`favorite-role-save-${props.entry.modelId}`}
                label={saveAction.pending() ? t("models.roleSaving") : t("models.roleSave")}
                busy={saveAction.pending()}
                onPress={() => void commit()}
              />
            </View>
          </If>
        </View>
      </View>
      <If when={editing() ? saveAction.error() : null}>
        {(err) => (
          <View class="pb-1.5 pl-8">
            <InlineError testID={`favorite-role-error-${props.entry.modelId}`} message={err()} onRetry={() => void commit()} onDismiss={saveAction.clearError} compact />
          </View>
        )}
      </If>
      <If when={starError()}>
        {(err) => (
          <View class="pb-1.5 pl-8">
            <InlineError testID={`favorite-star-error-${props.entry.modelId}`} message={err()} onRetry={() => void retryStar()} onDismiss={() => starError.set(null)} compact />
          </View>
        )}
      </If>
    </ReorderableRow>
  );
}

export function FavoriteModelsPane(
  props: { onInspectProvider?: (provider: string) => void; onPinTab?: () => void } = {},
) {
  const kept = signal<ResolvedFavoriteModel[] | null>(null);
  const live = () => favoriteModelRows();
  const rows = () => mergeKeptFavoriteRows(kept(), live());
  const firstStarredKey = () => rows().find((row) => row.starred)?.key ?? null;
  const canReorder = () => live().length > 1;
  const canOrganize = () => pickableModelGroups().length > 0;
  const organizing = () => organizingTopModels();
  const autoOrganizeSaving = signal(false);

  setOnOrganizeSettled(() => kept.set(null));
  cleanup(() => setOnOrganizeSettled(null));

  const keepRows = () => {
    props.onPinTab?.();
    if (untracked(kept) === null) kept.set(untracked(live));
  };

  const reorderAction = useFallibleAction();
  const lastReorder = signal<{ draggedKey: string; targetKey: string; edge: DropEdge } | null>(null);

  const handleReorder = (draggedKey: string, targetKey: string, edge: DropEdge) => {
    props.onPinTab?.();
    kept.set(null);
    lastReorder.set({ draggedKey, targetKey, edge });
    void reorderAction.run(() => reorderFavoriteModelsResult(draggedKey, targetKey, edge), {
      fallbackError: t("storeModels.favNotSaved"),
    });
  };

  const handleOrganize = () => {
    if (organizing() || !canOrganize()) return;
    props.onPinTab?.();
    void triggerOrganizeFavoriteModels();
  };

  const toggleAutoOrganize = async (next: boolean) => {
    if (autoOrganizeSaving()) return;
    props.onPinTab?.();
    autoOrganizeSaving.set(true);
    try {
      await setTopModelsAutoOrganize(next);
    } finally {
      autoOrganizeSaving.set(false);
    }
  };

  return (
    <View testID="favorite-models-group" class="flex-1 gap-2">
      <If when={rows().length === 0}>
        <View testID="favorite-models-empty" class="flex-1 items-center justify-center px-6 py-14">
          <View class="w-full max-w-[360px] items-center gap-3">
            <View
              class="h-10 w-10 items-center justify-center rounded-[12px] border border-foreground/[0.10] bg-foreground/[0.045]"
              style={{ borderCurve: "continuous" }}
            >
              <Icon name="sparkles" size={18} tone="muted" />
            </View>
            <View class="items-center gap-1">
              <Text class="text-center text-[14px] font-medium text-foreground">
                {t("models.organizeEmptyTitle")}
              </Text>
              <Text class="text-center text-[12px] leading-[18px] text-muted-foreground">
                {t("models.organizeEmptyDesc")}
              </Text>
            </View>
            <If when={canOrganize()}>
              <MacButton
                testID="favorite-models-organize"
                variant="primary"
                busy={organizing()}
                disabled={organizing()}
                label={organizing() ? t("models.organizing") : t("models.organizeEmptyCta")}
                onPress={() => void handleOrganize()}
              />
            </If>
          </View>
        </View>
      </If>
      <If when={rows().length > 0}>
        <View class="flex-row items-start justify-between gap-3 border-b-[0.5px] border-hairline pb-2.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-[13px] font-medium text-foreground">{t("models.favoritesGroup")}</Text>
            <Text class="text-[12px] leading-[16px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {t("models.favoritesPaneHint")}
            </Text>
          </View>
          <If when={canOrganize()}>
            <MacButton
              testID="favorite-models-organize"
              busy={organizing()}
              disabled={organizing()}
              label={organizing() ? t("models.organizing") : t("models.organize")}
              onPress={() => void handleOrganize()}
            />
          </If>
        </View>
        <View>
          <Each of={rows()} key={(m) => m.key}>
            {(entry, index) => (
              <FavoriteModelRow
                entry={entry()}
                primary={entry().key === firstStarredKey()}
                canReorder={canReorder()}
                last={index() === rows().length - 1}
                onStar={keepRows}
                onReorder={handleReorder}
                onInspectProvider={props.onInspectProvider}
              />
            )}
          </Each>
        </View>
        <If when={reorderAction.error()}>
          {(err) => (
            <InlineError
              testID="favorite-models-reorder-error"
              message={err()}
              onRetry={() => {
                const req = lastReorder();
                if (req) handleReorder(req.draggedKey, req.targetKey, req.edge);
              }}
              onDismiss={reorderAction.clearError}
              compact
              class="mt-1.5"
            />
          )}
        </If>
      </If>
      <View
        testID="favorite-models-auto-organize-row"
        class="mt-2 flex-row items-center justify-between gap-3 border-t-[0.5px] border-hairline pt-2.5"
      >
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[12px] font-medium text-foreground">{t("models.autoOrganizeLabel")}</Text>
          <Text class="text-[11px] leading-[15px] text-muted-foreground">
            {t("models.autoOrganizeHint")}
          </Text>
        </View>
        <ToggleSwitch
          testID="favorite-models-auto-organize-toggle"
          checked={topModelsAutoOrganize()}
          disabled={autoOrganizeSaving()}
          onChange={(next) => void toggleAutoOrganize(next)}
        />
      </View>
    </View>
  );
}
