import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../i18n";
import { providerName } from "../lib/format";
import {
  formatRoleTagsInput,
  normalizeTopModels,
  parseRoleTagsInput,
  type TopModelEntry,
} from "../lib/model-settings";
import {
  bootstrapData,
  catalogLabel,
  updateFavoriteModelRole,
} from "../store/app-store";
import { SHEET_INPUT } from "../ui/fields";
import { ModelMark } from "../ui/icons";
import { MacButton, SettingsGroup, Tag } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";
import { FavoriteStar } from "./FavoriteStar";

function FavoriteModelRow(props: { entry: TopModelEntry; last: boolean }) {
  const editing = signal(false);
  const noteDraft = signal("");
  const tagsDraft = signal("");
  const saveState = signal<"idle" | "saving" | "saved" | "error">("idle");
  const errorText = signal<string | null>(null);

  const label = () => catalogLabel(props.entry.provider, props.entry.modelId);
  const provider = () => providerName(props.entry.provider);
  const tags = () => props.entry.tags ?? [];

  const startEdit = () => {
    noteDraft.set(props.entry.roleNote ?? "");
    tagsDraft.set(formatRoleTagsInput(props.entry.tags));
    errorText.set(null);
    saveState.set("idle");
    editing.set(true);
  };

  const cancelEdit = () => {
    if (saveState() === "saving") return;
    errorText.set(null);
    saveState.set("idle");
    editing.set(false);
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
      editing.set(false);
      return;
    }
    saveState.set("error");
    errorText.set(result.message);
  };

  return (
    <View
      testID={`favorite-model-row-${props.entry.modelId}`}
      class={`gap-1.5 py-2.5 ${props.last ? "" : "border-b-[0.5px] border-hairline"}`}
    >
      <View class="min-h-[28px] flex-row items-center gap-2">
        <ModelMark provider={props.entry.provider} modelId={props.entry.modelId} size={15} />
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text
            testID={`favorite-model-label-${props.entry.modelId}`}
            class="text-[13px] font-medium text-foreground"
            style={{ numberOfLines: 1 }}
          >
            {label()}
          </Text>
          <Text class="shrink-0 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {provider()}
          </Text>
        </View>
        <If when={saveState() === "saved" && !editing()}>
          <Text
            testID={`favorite-role-saved-${props.entry.modelId}`}
            class="shrink-0 text-[11px] text-status-running"
          >
            {t("models.roleSaved")}
          </Text>
        </If>
        <If when={!editing()}>
          <MacButton
            testID={`favorite-model-edit-${props.entry.modelId}`}
            label={t("models.roleEdit")}
            onPress={startEdit}
          />
        </If>
        <FavoriteStar
          testID={`favorite-group-star-${props.entry.modelId}`}
          model={{ provider: props.entry.provider, modelId: props.entry.modelId, label: label() }}
        />
      </View>

      <If when={!editing()}>
        <Button
          testID={`favorite-model-preview-${props.entry.modelId}`}
          onPress={startEdit}
          class={`w-full flex-row flex-wrap items-center gap-1.5 rounded-[6px] px-1 py-0.5 ${FILL.idle}`}
        >
          <Text
            testID={`favorite-model-note-${props.entry.modelId}`}
            class={`min-w-0 flex-1 text-left text-[12px] ${
              props.entry.roleNote ? "text-muted-foreground" : "text-muted-foreground/60"
            }`}
            style={{ numberOfLines: 1 }}
          >
            {props.entry.roleNote ?? t("models.roleNoteEmpty")}
          </Text>
          <If when={tags().length > 0}>
            <View testID={`favorite-model-tags-${props.entry.modelId}`} class="flex-row flex-wrap items-center gap-1">
              <Each of={tags()} key={(tag) => tag}>
                {(tag) => <Tag testID={`favorite-model-tag-${props.entry.modelId}-${tag()}`} label={tag()} />}
              </Each>
            </View>
          </If>
        </Button>
      </If>

      <If when={editing()}>
        <View
          testID={`favorite-role-editor-${props.entry.modelId}`}
          class="gap-2 rounded-[10px] border border-foreground/[0.08] bg-foreground/[0.025] p-2.5"
          style={{ borderCurve: "continuous" }}
        >
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-muted-foreground">{t("models.roleNoteLabel")}</Text>
            <Input
              testID={`favorite-role-note-input-${props.entry.modelId}`}
              autoFocus
              disabled={saveState() === "saving"}
              value={noteDraft()}
              onChange={(e) => noteDraft.set(e.value)}
              onSubmit={() => void commit()}
              placeholder={t("models.roleNotePlaceholder")}
              class={`${SHEET_INPUT} w-full`}
            />
          </View>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-muted-foreground">{t("models.roleTagsLabel")}</Text>
            <Input
              testID={`favorite-role-tags-input-${props.entry.modelId}`}
              disabled={saveState() === "saving"}
              value={tagsDraft()}
              onChange={(e) => tagsDraft.set(e.value)}
              onSubmit={() => void commit()}
              placeholder={t("models.roleTagsPlaceholder")}
              class={`${SHEET_INPUT} w-full`}
            />
          </View>
          <If when={errorText()}>
            {(err) => (
              <Text
                testID={`favorite-role-error-${props.entry.modelId}`}
                class="text-[11px] text-status-error"
              >
                {err()}
              </Text>
            )}
          </If>
          <View class="flex-row items-center justify-end gap-2">
            <MacButton
              testID={`favorite-role-cancel-${props.entry.modelId}`}
              label={t("models.roleCancel")}
              disabled={saveState() === "saving"}
              onPress={cancelEdit}
            />
            <MacButton
              testID={`favorite-role-save-${props.entry.modelId}`}
              label={saveState() === "saving" ? t("models.roleSaving") : t("models.roleSave")}
              disabled={saveState() === "saving"}
              onPress={() => void commit()}
            />
          </View>
        </View>
      </If>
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
            {(entry, index) => (
              <FavoriteModelRow entry={entry()} last={index() === favorites().length - 1} />
            )}
          </Each>
        </SettingsGroup>
      </View>
    </If>
  );
}
