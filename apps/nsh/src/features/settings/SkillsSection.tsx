import { ClippedText } from "../../ui/clipped-text";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { Clipboard, effect, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { CairnArchivedSkill, CairnSkill } from "../../api/types";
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
import { SkeletonRows } from "../../ui/loading";
import { MacButton, SettingsGroup, SettingsIconBadge, SettingsRow } from "../../ui/primitives";
import { type FallibleAction, useFallibleAction } from "../../ui/fallible-action";
import { InlineError, InlineErrorSlot } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { FormSheet, RowMenuButton, SectionHeader, SheetCard, SheetRow } from "../../ui/settings-parts";
import { AppScroll } from "../../ui/app-scroll";

export const importSkillOpen = signal(false);

const TWO_LINES = 200;

const textUnits = (text: string) => [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);

const skillKey = (s: CairnSkill) => s.id ?? s.name ?? "";

function SkillRow(props: { skill: CairnSkill; action: FallibleAction<string>; onRead: () => void }) {
  const open = signal(false);
  const name = () => props.skill.name ?? "";
  const description = () => (props.skill.description ?? "").trim();
  const off = () => props.skill.enabled === false;
  return (
    <View
      testID={`skill-row-${skillKey(props.skill)}`}
      class="flex-row items-start gap-3 border-b-[0.5px] border-hairline py-2.5 last:border-b-0"
    >
      <View class={`min-w-0 flex-1 gap-0.5 ${off() ? "opacity-60" : ""}`}>
        <ClippedText class="text-[13px] font-medium text-foreground" text={off() ? t("skills.disabledSuffix", { name: name() }) : name()} />
        <If when={description().length > 0}>
          <Text class="text-[12px] leading-[17px] text-muted-foreground" style={{ numberOfLines: open() ? 0 : 2 }}>
            {description()}
          </Text>
        </If>
        <If when={textUnits(description()) > TWO_LINES}>
          <Button
            testID={`skill-more-${skillKey(props.skill)}`}
            onPress={() => open.update((v) => !v)}
            class="self-start rounded-[5px] hover:opacity-70"
          >
            <Text class="text-[12px] font-medium text-foreground">{open() ? t("skills.collapse") : t("skills.expand")}</Text>
          </Button>
        </If>
      </View>
      <RowMenuButton
        testID={`skill-menu-${skillKey(props.skill)}`}
        accessibilityLabel={t("skills.actionsFor", { name: name() })}
        menu={() => [
          { label: t("skills.viewMd"), symbol: "doc.text", onSelect: props.onRead },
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
  const reading = signal<{ name: string; text: string } | null>(null);
  const restoreAction = useFallibleAction<string>();
  const skillAction = useFallibleAction<string>();
  const shown = () => {
    const q = settingsQuery().trim().toLowerCase();
    return (bootstrapData()?.skills ?? []).filter(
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
  effect(() => {
    if (bootstrapData()?.teamId) untracked(() => void loadArchivedSkills());
  });
  const read = async (skill: CairnSkill) => {
    const text = await readSkill(skillKey(skill));
    if (text !== null) reading.set({ name: skill.name ?? "", text });
  };
  effect(() => {
    const wanted = settingsSkillId();
    if (!wanted) return;
    settingsSkillId.set("");
    const skill = untracked(bootstrapData)?.skills?.find((candidate) => candidate.id === wanted);
    if (skill) untracked(() => void read(skill));
  });
  return (
    <View testID="settings-skills-section" class="gap-5">
      <If when={!settingsQuery().trim()}>
        <SettingsGroup>
          <SettingsRow label={t("skills.globalInstructions")} description={t("skills.globalInstructionsDesc")}>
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
      </If>
      <InlineErrorSlot
        compact
        slotHeight={36}
        slotTestID="skills-action-error-slot"
        testID="skills-action-error"
        message={skillAction.error()}
        onDismiss={skillAction.clearError}
      />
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
          <View>
            <SectionHeader title={g().title} detail={t("skills.countSuffix", { count: g().items.length })} />
            <SettingsGroup>
              <Each of={g().items} key={skillKey}>
                {(s) => <SkillRow skill={s()} action={skillAction} onRead={() => void read(s())} />}
              </Each>
            </SettingsGroup>
          </View>
        )}
      </Each>
      <If when={archived().length > 0}>
        <View testID="skills-archived-section">
          <SectionHeader title={t("skills.archivedGroup")} detail={t("skills.countSuffix", { count: archived().length })} />
          <SettingsGroup>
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
          <View class="h-[40px] justify-center">
            <If when={restoreAction.error()}>
              {(message) => (
                <InlineError
                  compact
                  testID="skills-restore-error"
                  message={message()}
                  onDismiss={restoreAction.clearError}
                />
              )}
            </If>
          </View>
        </View>
      </If>
      <ImportSkillSheet />
      <FormSheet
        testID="skill-reader"
        open={reading() !== null}
        width={600}
        icon={<SettingsIconBadge icon="layers" size={24} />}
        title={reading()?.name ?? ""}
        confirm={t("skills.copyAll")}
        onConfirm={() => void Clipboard.writeText(reading()?.text ?? "")}
        onClose={() => reading.set(null)}
      >
        <AppScroll fadeEdges class="h-[360px] rounded-[14px] bg-card" contentClass="p-3.5">
          <Text class="font-mono text-[12px] leading-[18px] text-foreground" style={{ userSelect: "text" }}>
            {reading()?.text ?? ""}
          </Text>
        </AppScroll>
      </FormSheet>
    </View>
  );
}
