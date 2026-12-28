import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "../i18n";
import { providerName } from "../lib/format";
import {
  formatRoleTagsInput,
  normalizeTopModels,
  parseRoleTagsInput,
  splitVisibleFavoriteTags,
  type TopModelEntry,
} from "../lib/model-settings";
import { appZoom, bootstrapData, catalogLabel, updateFavoriteModelRole } from "../store/app-store";
import { NativePopover } from "../ui/anchored-popover";
import { SHEET_INPUT } from "../ui/fields";
import { NativePressButton } from "../ui/floating-primitives";
import { Icon, ModelMark } from "../ui/icons";
import { MacButton, SettingsGroup, Tag } from "../ui/primitives";
import { FavoriteStar } from "./FavoriteStar";

function FavoriteModelRow(props: { entry: TopModelEntry; last: boolean }) {
  const open = signal(false);
  const noteDraft = signal("");
  const tagsDraft = signal("");
  const saveState = signal<"idle" | "saving" | "saved" | "error">("idle");
  const errorText = signal<string | null>(null);

  const label = () => catalogLabel(props.entry.provider, props.entry.modelId);
  const provider = () => providerName(props.entry.provider);
  const tags = () => props.entry.tags ?? [];
  const chipSlice = () => splitVisibleFavoriteTags(tags(), 2);

  const openPopover = () => {
    if (open()) return;
    noteDraft.set(props.entry.roleNote ?? "");
    tagsDraft.set(formatRoleTagsInput(props.entry.tags));
    errorText.set(null);
    saveState.set("idle");
    open.set(true);
  };

  const closePopover = () => {
    if (saveState() === "saving") return;
    errorText.set(null);
    if (saveState() === "error") saveState.set("idle");
    open.set(false);
  };

  const commit = async () => {
    if (saveState() === "saving") return;
    saveState.set("saving");
    errorText.set(null);
    const result = await updateFavoriteModelRole(props.entry.provider, props.entry.modelId, {
      roleNote: noteDraft().trim() || null,
      tags: parseRoleTagsInput(tagsDraft()),
    });
    if (result.ok) {
      saveState.set("saved");
      open.set(false);
      return;
    }
    saveState.set("error");
    errorText.set(result.message);
  };

  return (
    <View
      testID={`favorite-model-row-${props.entry.modelId}`}
      class={`h-[36px] flex-row items-center gap-2 ${props.last ? "" : "border-b-[0.5px] border-hairline"}`}
    >
      <FavoriteStar
        testID={`favorite-group-star-${props.entry.modelId}`}
        model={{ provider: props.entry.provider, modelId: props.entry.modelId, label: label() }}
      />
      <ModelMark provider={props.entry.provider} modelId={props.entry.modelId} size={15} />
      <Text
        testID={`favorite-model-label-${props.entry.modelId}`}
        class="min-w-0 flex-1 text-[13px] font-medium text-foreground"
        style={{ numberOfLines: 1 }}
      >
        {label()}
      </Text>
      <NativePopover
        testID={`favorite-role-popover-${props.entry.modelId}`}
        zoom={appZoom()}
        open={open()}
        onOpenChange={(next) => (next ? openPopover() : closePopover())}
        width={280}
        estimatedHeight={172}
        placement="bottom"
        align="end"
        offset={6}
        trigger={({ measure, warmAnchor }) => (
          <View class="relative shrink-0 flex-row items-center gap-1">
            {measure}
            <If when={saveState() === "saved" && !open()}>
              <Text testID={`favorite-role-saved-${props.entry.modelId}`} class="shrink-0 text-[11px] text-status-running">
                {t("models.roleSaved")}
              </Text>
            </If>
            <If when={chipSlice().visible.length > 0}>
              <View testID={`favorite-model-tags-${props.entry.modelId}`} class="flex-row items-center gap-1">
                <Each of={chipSlice().visible} key={(tag) => tag}>
                  {(tag) => (
                    <NativePressButton
                      testID={`favorite-model-tag-${props.entry.modelId}-${tag()}`}
                      accessibilityLabel={t("models.roleEdit")}
                      active={open()}
                      onHover={warmAnchor}
                      onPressDown={openPopover}
                      class="shrink-0 rounded-[5px]"
                    >
                      <Tag label={tag()} />
                    </NativePressButton>
                  )}
                </Each>
                <If when={chipSlice().overflowCount > 0}>
                  <NativePressButton
                    testID={`favorite-model-tags-more-${props.entry.modelId}`}
                    accessibilityLabel={t("models.roleEdit")}
                    active={open()}
                    onHover={warmAnchor}
                    onPressDown={openPopover}
                    class="shrink-0 rounded-[5px]"
                  >
                    <Tag label={`+${chipSlice().overflowCount}`} />
                  </NativePressButton>
                </If>
              </View>
            </If>
            <If when={chipSlice().visible.length === 0 && Boolean(props.entry.roleNote)}>
              <NativePressButton
                testID={`favorite-model-note-${props.entry.modelId}`}
                accessibilityLabel={t("models.roleEdit")}
                active={open()}
                onHover={warmAnchor}
                onPressDown={openPopover}
                class="max-w-[140px] shrink-0 rounded-[5px] px-1.5 py-[1px]"
              >
                <Text class="text-[11px] leading-[16px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {props.entry.roleNote}
                </Text>
              </NativePressButton>
            </If>
            <NativePressButton
              testID={`favorite-model-edit-${props.entry.modelId}`}
              accessibilityLabel={t("models.roleEdit")}
              active={open()}
              onHover={warmAnchor}
              onPressDown={openPopover}
              class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px]"
            >
              <Icon name="plus" size={12} tone="muted" />
            </NativePressButton>
          </View>
        )}
      >
        <View testID={`favorite-role-editor-${props.entry.modelId}`} class="gap-2.5 p-3">
          <View class="flex-row items-center gap-1.5">
            <ModelMark provider={props.entry.provider} modelId={props.entry.modelId} size={14} />
            <Text class="min-w-0 flex-1 text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {label()}
            </Text>
            <Text class="shrink-0 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {provider()}
            </Text>
          </View>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-muted-foreground">{t("models.roleTagsLabel")}</Text>
            <Input
              testID={`favorite-role-tags-input-${props.entry.modelId}`}
              autoFocus
              disabled={saveState() === "saving"}
              value={tagsDraft()}
              onChange={(e) => tagsDraft.set(e.value)}
              onSubmit={() => void commit()}
              placeholder={t("models.roleTagsPlaceholder")}
              class={`${SHEET_INPUT} w-full`}
            />
          </View>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-muted-foreground">{t("models.roleNoteLabel")}</Text>
            <Input
              testID={`favorite-role-note-input-${props.entry.modelId}`}
              disabled={saveState() === "saving"}
              value={noteDraft()}
              onChange={(e) => noteDraft.set(e.value)}
              onSubmit={() => void commit()}
              placeholder={t("models.roleNotePlaceholder")}
              class={`${SHEET_INPUT} w-full`}
            />
          </View>
          <If when={errorText()}>
            {(err) => (
              <Text testID={`favorite-role-error-${props.entry.modelId}`} class="text-[11px] text-status-error">
                {err()}
              </Text>
            )}
          </If>
          <View class="flex-row items-center justify-end gap-1.5">
            <MacButton
              testID={`favorite-role-cancel-${props.entry.modelId}`}
              label={t("models.roleCancel")}
              disabled={saveState() === "saving"}
              onPress={closePopover}
            />
            <MacButton
              testID={`favorite-role-save-${props.entry.modelId}`}
              label={saveState() === "saving" ? t("models.roleSaving") : t("models.roleSave")}
              disabled={saveState() === "saving"}
              onPress={() => void commit()}
            />
          </View>
        </View>
      </NativePopover>
    </View>
  );
}

export function FavoriteModelsGroup() {
  const favorites = () => normalizeTopModels(bootstrapData()?.topModels?.models);

  return (
    <If when={favorites().length > 0}>
      <View testID="favorite-models-group">
        <SettingsGroup title={t("models.favoritesGroup")} note={t("models.favoritesNote")}>
          <Each of={favorites()} key={(m) => `${m.provider}:${m.modelId}`}>
            {(entry, index) => <FavoriteModelRow entry={entry()} last={index() === favorites().length - 1} />}
          </Each>
        </SettingsGroup>
      </View>
    </If>
  );
}
