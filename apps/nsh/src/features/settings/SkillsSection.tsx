import { ClippedText } from "../../ui/clipped-text";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { Clipboard, effect, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import type { CairnArchivedSkill, CairnSkill } from "../../api/types";
import { isPhone } from "../../lib/phone";
import { t } from "../../i18n";
import { isBootstrapPending } from "../../lib/async-list-state";
import { groupSkillsBySource } from "../../lib/settings-presenters";
import {
  addSkill,
  archivedSkills,
  bootstrapData,
  browseProjectFolder,
  connectionState,
  loadArchivedSkills,
  readSkill,
  restoreSkill,
  settingsQuery,
  settingsSkillId,
} from "../../store/app-store";
import { openGlobalInstructionsResult, removeSkillResult, toggleSkillResult } from "../../store/app-store/settings";
import { Icon } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import {
  MacButton,
  SettingsGroup,
  SettingsIconBadge,
  SettingsPressRow,
  SettingsRow,
} from "../../ui/primitives";
import { type FallibleAction, useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { FormSheet, RowMenuButton, SheetCard, SheetRow, ToggleSwitch } from "../../ui/settings-parts";
import { BackButton } from "../../ui/top-bar";
import { AppScroll } from "../../ui/app-scroll";

export const importSkillOpen = signal(false);

const skillKey = (s: CairnSkill) => s.id ?? s.name ?? "";

function SkillRow(props: {
  skill: CairnSkill;
  last: boolean;
  action: FallibleAction<string>;
  onOpen: () => void;
}) {
  const name = () => props.skill.name ?? "";
  const description = () => (props.skill.description ?? "").trim();
  const off = () => props.skill.enabled === false;
  return (
    <View class={`flex-row items-center gap-1 ${props.last ? "" : "border-b-[0.5px] border-hairline"}`}>
      <View class="min-w-0 flex-1">
        <SettingsPressRow
          testID={`skill-row-${skillKey(props.skill)}`}
          last
          onPress={props.onOpen}
        >
          <View class={`min-w-0 flex-1 gap-0.5 ${off() ? "opacity-60" : ""}`}>
            <View class="flex-row items-center gap-1.5 min-w-0">
              <ClippedText class="min-w-0 shrink text-[13px] font-medium text-foreground" text={name()} />
              <If when={off()}>
                <Text
                  class="h-4 shrink-0 rounded-[5px] bg-foreground/[0.07] px-1.5 text-[11px] leading-[16px] text-muted-foreground"
                  style={{ borderCurve: "continuous", numberOfLines: 1 }}
                >
                  {t("hover.skill.off")}
                </Text>
              </If>
            </View>
            <If when={description().length > 0}>
              <Text class="text-[12px] leading-[17px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {description()}
              </Text>
            </If>
          </View>
          <Icon name="chevron-right" size={16} tone="muted" />
        </SettingsPressRow>
      </View>
      <View class="shrink-0 pr-0.5">
        <RowMenuButton
          testID={`skill-menu-${skillKey(props.skill)}`}
          accessibilityLabel={t("skills.actionsFor", { name: name() })}
          menu={() => [
            { label: t("skills.viewMd"), symbol: "doc.text", onSelect: props.onOpen },
            { label: t("skills.copyName"), symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(name()) },
            {
              label: off() ? t("skills.enable") : t("skills.disable"),
              symbol: off() ? "checkmark.circle" : "pause.circle",
              disabled: props.action.pending(),
              onSelect: () =>
                void props.action.run(() => toggleSkillResult(skillKey(props.skill), off()), {
                  key: `toggle:${skillKey(props.skill)}`,
                  fallbackError: t("storeSettings.saveFailedShort"),
                }),
            },
            { type: "separator" },
            {
              label: t("skills.archive"),
              symbol: "archivebox",
              disabled: props.action.pending(),
              onSelect: () =>
                void props.action.run(() => removeSkillResult(skillKey(props.skill), name()), {
                  key: `remove:${skillKey(props.skill)}`,
                  fallbackError: t("storeSettings.removeFailed"),
                }),
            },
          ]}
        />
      </View>
    </View>
  );
}

function ArchivedSkillRow(props: { skill: CairnArchivedSkill; busy: boolean; disabled: boolean; onRestore: () => void }) {
  const name = () => props.skill.name;
  const description = () => (props.skill.description ?? "").trim();
  return (
    <View
      testID={`archived-skill-row-${props.skill.id}`}
      class="flex-row items-center gap-3 border-b-[0.5px] border-hairline py-2.5 last:border-b-0"
    >
      <View class="min-w-0 flex-1 gap-0.5 opacity-75">
        <ClippedText class="text-[13px] font-medium text-foreground" text={name()} />
        <If when={description().length > 0}>
          <Text class="text-[12px] leading-[17px] text-muted-foreground" style={{ numberOfLines: 2 }}>
            {description()}
          </Text>
        </If>
      </View>
      <MacButton
        testID={`skill-restore-${props.skill.id}`}
        class="w-[84px]"
        label={t("skills.restore")}
        busy={props.busy}
        disabled={props.disabled}
        onPress={props.onRestore}
      />
    </View>
  );
}

function ImportSkillSheet() {
  const source = signal("");
  const importAction = useFallibleAction({ resetOn: () => [importSkillOpen(), source()] });
  const close = () => {
    source.set("");
    importAction.clearError();
    importSkillOpen.set(false);
  };
  const submit = async () => {
    const raw = source().trim();
    if (!raw) return;
    const ok = await importAction.run(
      () => addSkill(/^https?:\/\//.test(raw) ? { url: raw } : { localPath: raw }),
      { fallbackError: t("storeSettings.importFailed") },
    );
    if (ok) close();
  };
  return (
    <FormSheet
      testID="skill-sheet"
      open={importSkillOpen()}
      icon={<SettingsIconBadge icon="layers" size={24} />}
      title={t("skills.importTitle")}
      confirm={t("skills.import")}
      busy={importAction.pending()}
      disabled={source().trim().length === 0}
      error={importAction.error()}
      onDismissError={importAction.clearError}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("skills.sourceLabel")} hint={t("skills.sourceHint")}>
          <View class="flex-row items-center gap-1.5">
            <Input
              {...LITERAL_TEXT} testID="skill-source"
              autoFocus
              value={source()}
              onChange={(e) => source.set(e.value)}
              placeholder="https://github.com/…"
              class={SHEET_INPUT}
              style={{ width: 200 }}
            />
            <MacButton
              label={t("skills.browse")}
              accessibilityLabel={t("skills.pickFolder")}
              onPress={() =>
                void browseProjectFolder().then((path) => {
                  if (path) source.set(path);
                })
              }
            />
          </View>
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

export function SkillsSection() {
  const docText = signal<string | null>(null);
  const docLoading = signal(false);
  const docError = signal<string | null>(null);
  const restoreAction = useFallibleAction<string>();
  const skillAction = useFallibleAction<string>();
  let docRequestSeq = 0;
  let loadedDocForKey = "";

  const allSkills = () => bootstrapData()?.skills ?? [];
  const selectedSkill = () => {
    const key = settingsSkillId();
    if (!key) return null;
    return allSkills().find((s) => skillKey(s) === key) ?? null;
  };
  const selectedSourceTitle = () => {
    const current = selectedSkill();
    if (!current) return "";
    return groupSkillsBySource([current])[0]?.title ?? "";
  };
  const shown = () => {
    const q = settingsQuery().trim().toLowerCase();
    return allSkills().filter(
      (s) => !q || `${s.name ?? ""} ${s.description ?? ""}`.toLowerCase().includes(q),
    );
  };
  const archived = () => {
    const q = settingsQuery().trim().toLowerCase();
    return archivedSkills().filter(
      (s) => !q || `${s.name} ${s.description ?? ""}`.toLowerCase().includes(q),
    );
  };
  const groups = () => groupSkillsBySource(shown());

  const loadSkillDoc = async (skill: CairnSkill) => {
    const seq = ++docRequestSeq;
    docLoading.set(true);
    docError.set(null);
    docText.set(null);
    try {
      const text = await readSkill(skillKey(skill));
      if (seq !== docRequestSeq) return;
      if (text === null) {
        docError.set(t("skills.detailLoadFailed"));
      } else {
        docText.set(text);
      }
    } catch {
      if (seq !== docRequestSeq) return;
      docError.set(t("skills.detailLoadFailed"));
    } finally {
      if (seq === docRequestSeq) docLoading.set(false);
    }
  };

  const openDetail = (skill: CairnSkill) => {
    settingsSkillId.set(skillKey(skill));
  };

  const closeDetail = () => {
    docRequestSeq += 1;
    loadedDocForKey = "";
    settingsSkillId.set("");
    docText.set(null);
    docError.set(null);
    docLoading.set(false);
  };

  effect(() => {
    if (bootstrapData()?.teamId) untracked(() => void loadArchivedSkills());
  });
  effect(() => {
    if (settingsQuery().trim().length > 0 && untracked(settingsSkillId)) {
      untracked(closeDetail);
    }
  });
  effect(() => {
    const current = selectedSkill();
    if (!current) {
      if (loadedDocForKey) {
        docRequestSeq += 1;
        loadedDocForKey = "";
        docText.set(null);
        docError.set(null);
        docLoading.set(false);
      }
      return;
    }
    const key = skillKey(current);
    if (key === loadedDocForKey) return;
    loadedDocForKey = key;
    untracked(() => void loadSkillDoc(current));
  });

  return (
    <View testID="settings-skills-section" class="gap-5">
      <If when={selectedSkill()}>
        {(skill) => {
          const key = () => skillKey(skill());
          const name = () => skill().name ?? "";
          const description = () => (skill().description ?? "").trim();
          const off = () => skill().enabled === false;
          return (
            <View testID={`skill-detail-${key()}`} class="gap-4">
              <If when={isPhone}>
                <View class="flex-row items-center gap-2.5">
                  <BackButton
                    testID="skill-detail-back"
                    label={t("skills.backLabel")}
                    onPress={closeDetail}
                  />
                </View>
              </If>

              <SettingsGroup>
                <View class="flex-row items-center gap-3 py-3">
                  <SettingsIconBadge icon="layers" size={32} />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row items-center gap-2 min-w-0">
                      <ClippedText class="min-w-0 shrink text-[15px] font-semibold text-foreground" text={name()} />
                      <If when={off()}>
                        <Text
                          class="h-4 shrink-0 rounded-[5px] bg-foreground/[0.07] px-1.5 text-[11px] leading-[16px] text-muted-foreground"
                          style={{ borderCurve: "continuous", numberOfLines: 1 }}
                        >
                          {t("hover.skill.off")}
                        </Text>
                      </If>
                    </View>
                    <If when={selectedSourceTitle().length > 0}>
                      <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                        {selectedSourceTitle()}
                      </Text>
                    </If>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-2">
                    <Text class="text-[12px] text-muted-foreground">{t("skills.detailEnabled")}</Text>
                    <ToggleSwitch
                      testID={`skill-detail-toggle-${key()}`}
                      accessibilityLabel={t("skills.detailEnabled")}
                      checked={!off()}
                      disabled={skillAction.pending()}
                      onChange={() =>
                        void skillAction.run(() => toggleSkillResult(key(), off()), {
                          key: `toggle:${key()}`,
                          fallbackError: t("storeSettings.saveFailedShort"),
                        })
                      }
                    />
                  </View>
                </View>

                <If when={description().length > 0}>
                  <View class="border-t-[0.5px] border-hairline py-3">
                    <Text
                      class="text-[13px] leading-[20px] text-foreground/85"
                      style={{ userSelect: "text" }}
                    >
                      {description()}
                    </Text>
                  </View>
                </If>

                <View class="flex-row flex-wrap items-center gap-2 border-t-[0.5px] border-hairline py-2.5">
                  <MacButton
                    testID={`skill-copy-name-${key()}`}
                    label={t("skills.copyName")}
                    onPress={() => void Clipboard.writeText(name())}
                  />
                  <If when={Boolean(docText())}>
                    <MacButton
                      testID={`skill-copy-all-${key()}`}
                      label={t("skills.copyAll")}
                      onPress={() => void Clipboard.writeText(docText() ?? "")}
                    />
                  </If>
                  <MacButton
                    testID={`skill-archive-${key()}`}
                    label={t("skills.archive")}
                    disabled={skillAction.pending()}
                    onPress={() =>
                      void skillAction
                        .run(() => removeSkillResult(key(), name()), {
                          key: `remove:${key()}`,
                          fallbackError: t("storeSettings.removeFailed"),
                        })
                        .then((ok) => {
                          if (ok) closeDetail();
                        })
                    }
                  />
                </View>
              </SettingsGroup>

              <InlineErrorSlot
                compact
                slotTestID="skills-action-error-slot"
                testID="skills-action-error"
                message={skillAction.error()}
                onDismiss={skillAction.clearError}
              />

              <SettingsGroup title={t("skills.detailDocTitle")}>
                <View testID="skill-reader" class="py-2.5">
                  <If when={docLoading()}>
                    <SkeletonRows count={4} label={t("skills.loading")} />
                  </If>
                  <InlineErrorSlot
                    compact
                    testID="skill-doc-error"
                    message={!docLoading() ? docError() : null}
                    onRetry={() => void loadSkillDoc(skill())}
                    onDismiss={() => docError.set(null)}
                  />
                  <If when={!docLoading() && !docError() && docText() !== null}>
                    <If
                      when={(docText() ?? "").trim().length > 0}
                      else={
                        <Text class="py-4 text-center text-[12px] text-muted-foreground">
                          {t("skills.detailEmptyDoc")}
                        </Text>
                      }
                    >
                      <AppScroll fadeEdges style={{ maxHeight: 380 }} contentClass="py-1">
                        <Text
                          class="font-mono text-[12px] leading-[19px] text-foreground"
                          style={{ userSelect: "text" }}
                        >
                          {docText() ?? ""}
                        </Text>
                      </AppScroll>
                    </If>
                  </If>
                </View>
              </SettingsGroup>
            </View>
          );
        }}
      </If>

      <If when={!selectedSkill()}>
        <View class="gap-5">
          <If when={!settingsQuery().trim()}>
            <View>
              <SettingsGroup>
                <SettingsRow
                  iconBadge={<SettingsIconBadge icon="file-text" size={24} />}
                  label={t("skills.globalInstructions")}
                  description={t("skills.globalInstructionsDesc")}
                >
                  <MacButton
                    testID="instructions-edit"
                    label={t("skills.edit")}
                    busy={skillAction.pendingKey() === "instructions"}
                    disabled={skillAction.pending()}
                    onPress={() =>
                      void skillAction.run(() => openGlobalInstructionsResult(), {
                        key: "instructions",
                        fallbackError: t("storeSettings.readGlobalFailed"),
                      })
                    }
                  />
                </SettingsRow>
              </SettingsGroup>
              <InlineErrorSlot
                compact
                class="pt-2"
                slotTestID="skills-action-error-slot"
                testID="skills-action-error"
                message={skillAction.error()}
                onDismiss={skillAction.clearError}
              />
            </View>
          </If>
          <If when={Boolean(settingsQuery().trim())}>
            <InlineErrorSlot
              compact
              slotTestID="skills-action-error-slot"
              testID="skills-action-error"
              message={skillAction.error()}
              onDismiss={skillAction.clearError}
            />
          </If>
          <If when={shown().length === 0 && isBootstrapPending(connectionState(), bootstrapData() !== null)}>
            <View testID="skills-loading" class="px-2 py-2">
              <SkeletonRows count={3} label={t("skills.loading")} />
            </View>
          </If>
          <If when={shown().length === 0 && archived().length === 0 && !isBootstrapPending(connectionState(), bootstrapData() !== null)}>
            <Text class="py-10 text-center text-[13px] text-muted-foreground">
              {settingsQuery().trim() ? t("skills.emptyMatch") : t("skills.empty")}
            </Text>
          </If>
          <Each of={groups()} key={(g) => g.key}>
            {(g) => (
              <View testID={`skills-group-${g().key}`}>
                <SettingsGroup
                  title={g().title}
                  note={t("skills.countSuffix", { count: g().items.length })}
                >
                  <Each of={g().items} key={skillKey}>
                    {(s, index) => (
                      <SkillRow
                        skill={s()}
                        last={index() === g().items.length - 1}
                        action={skillAction}
                        onOpen={() => openDetail(s())}
                      />
                    )}
                  </Each>
                </SettingsGroup>
              </View>
            )}
          </Each>
          <If when={archived().length > 0}>
            <View testID="skills-archived-section">
              <SettingsGroup
                title={t("skills.archivedGroup")}
                note={t("skills.countSuffix", { count: archived().length })}
              >
                <Each of={archived()} key={(s) => s.id}>
                  {(s) => (
                    <ArchivedSkillRow
                      skill={s()}
                      busy={restoreAction.pendingKey() === s().id}
                      disabled={restoreAction.pending()}
                      onRestore={() =>
                        void restoreAction.run(() => restoreSkill(s().id), {
                          key: s().id,
                          fallbackError: t("storeSettings.restoreSkillFailed"),
                        })
                      }
                    />
                  )}
                </Each>
              </SettingsGroup>
              <InlineErrorSlot
                compact
                testID="skills-restore-error"
                message={restoreAction.error()}
                onDismiss={restoreAction.clearError}
                class="pt-1.5"
              />
            </View>
          </If>
        </View>
      </If>

      <ImportSkillSheet />
    </View>
  );
}
