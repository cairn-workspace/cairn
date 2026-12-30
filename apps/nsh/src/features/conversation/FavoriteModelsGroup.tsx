import { signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { isFreeModel, stripFreeModelLabel } from "../../../../../packages/shared/src/models/model-display";
import { t } from "../../i18n";
import {
  mergeKeptFavoriteRows,
  type DisplayedFavoriteRow,
  type ResolvedFavoriteModel,
  type TopModelEntry,
} from "../../lib/model-settings";
import {
  applyFavoriteModelsPresetResult,
  favoriteModelRows,
  pickableModelGroups,
  reorderFavoriteModelsResult,
  showToast,
  toggleFavoriteModelResult,
  updateFavoriteModelRole,
} from "../../store/app-store";
import { type DropEdge, ReorderableRow } from "../../ui/drag-reorder";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { NativePressButton } from "../../ui/floating-primitives";
import { ModelMark } from "../../ui/icons";
import { MacButton, SettingsGroup, Tag } from "../../ui/primitives";
import { ELEVATION } from "../../ui/surface-tokens";
import { FavoriteStar } from "./FavoriteStar";
import { FavoriteTeamPresetSheet } from "./FavoriteTeamPresetSheet";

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
      <View class="min-h-[38px] flex-row items-center gap-2 py-1">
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
          class={`min-w-0 shrink-0 text-[13px] font-medium ${unavailable() ? "text-muted-foreground" : "text-foreground"}`}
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
                class={`${SHEET_INPUT} w-[200px]`}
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

export function FavoriteModelsGroup(props: { onInspectProvider?: (provider: string) => void } = {}) {
  const kept = signal<ResolvedFavoriteModel[] | null>(null);
  const live = () => favoriteModelRows();
  const rows = () => mergeKeptFavoriteRows(kept(), live());
  const firstStarredKey = () => rows().find((row) => row.starred)?.key ?? null;
  const canReorder = () => live().length > 1;

  const keepRows = () => {
    if (untracked(kept) === null) kept.set(untracked(live));
  };

  const reorderAction = useFallibleAction();
  const lastReorder = signal<{ draggedKey: string; targetKey: string; edge: DropEdge } | null>(null);
  const pairOpen = signal(false);
  const undoSnapshot = signal<TopModelEntry[] | null>(null);
  const canPair = () => pickableModelGroups().length > 0;

  const undoPair = async () => {
    const prev = undoSnapshot();
    if (!prev) return;
    const res = await applyFavoriteModelsPresetResult(prev);
    if (res.ok) {
      kept.set(null);
      undoSnapshot.set(null);
      showToast(t("models.autoPairUndone"));
    }
  };

  const handleReorder = (draggedKey: string, targetKey: string, edge: DropEdge) => {
    kept.set(null);
    lastReorder.set({ draggedKey, targetKey, edge });
    void reorderAction.run(() => reorderFavoriteModelsResult(draggedKey, targetKey, edge), {
      fallbackError: t("storeModels.favNotSaved"),
    });
  };

  return (
    <>
      <If when={rows().length === 0 && canPair()}>
        <View testID="favorite-models-empty-pair">
          <SettingsGroup title={t("models.favoritesGroup")}>
            <View class="min-h-[48px] flex-row items-center justify-between gap-3 py-2.5">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-[13px] font-medium text-foreground">{t("models.autoPairEmptyTitle")}</Text>
                <Text class="text-[12px] text-muted-foreground">{t("models.autoPairEmptyDesc")}</Text>
              </View>
              <MacButton
                testID="favorite-models-auto-pair"
                variant="primary"
                label={t("models.autoPair")}
                onPress={() => pairOpen.set(true)}
              />
            </View>
          </SettingsGroup>
        </View>
      </If>
      <If when={rows().length > 0}>
        <View testID="favorite-models-group">
          <SettingsGroup
            title={t("models.favoritesGroup")}
            note={t("models.favoritesNote")}
            action={
              canPair() ? (
                <View class="flex-row items-center gap-1.5">
                  <If when={undoSnapshot() !== null}>
                    <MacButton
                      testID="favorite-models-undo-pair"
                      label={t("models.undoPair")}
                      onPress={() => void undoPair()}
                    />
                  </If>
                  <MacButton
                    testID="favorite-models-auto-pair"
                    label={t("models.autoPair")}
                    onPress={() => pairOpen.set(true)}
                  />
                </View>
              ) : undefined
            }
          >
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
          </SettingsGroup>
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
        </View>
      </If>
      <FavoriteTeamPresetSheet
        open={pairOpen()}
        onClose={() => pairOpen.set(false)}
        onApplied={(prev) => {
          kept.set(null);
          undoSnapshot.set(prev);
        }}
      />
    </>
  );
}
