import { ClippedText } from "../../ui/clipped-text";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { Clipboard, effect, signal, Text, untracked, View } from "nsh";
import { Button, Collapsible, Input } from "nsh/base";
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
import { FoldChevron } from "../../ui/fold-chevron";
import { SkeletonRows } from "../../ui/loading";
import { MacButton, SettingsGroup, SettingsIconBadge, SettingsRow } from "../../ui/primitives";
import { type FallibleAction, useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { FormSheet, RowMenuButton, SheetCard, SheetRow } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";
import { AppScroll } from "../../ui/app-scroll";

export const importSkillOpen = signal(false);

const TWO_LINES = 150;

const textUnits = (text: string) => [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);

const skillKey = (s: CairnSkill) => s.id ?? s.name ?? "";

function SkillRow(props: { skill: CairnSkill; action: FallibleAction<string>; onRead: () => void }) {
  const open = signal(false);
  const name = () => props.skill.name ?? "";
  const description = () => (props.skill.description ?? "").trim();
  const off = () => props.skill.enabled === false;
  const expandable = () => textUnits(description()) > TWO_LINES;
  const toggleOpen = () => {
    if (expandable()) open.update((v) => !v);
  };
  return (
    <View
      testID={`skill-row-${skillKey(props.skill)}`}
      class="border-b-[0.5px] border-hairline py-2.5 last:border-b-0"
    >
      <View class="flex-row items-center gap-3">
        <View
          onPress={expandable() ? toggleOpen : undefined}
          style={expandable() ? { borderCurve: "continuous", cursor: "pointer" } : undefined}
          class={`min-w-0 flex-1 gap-0.5 ${expandable() ? "-mx-1.5 rounded-[8px] px-1.5 py-0.5 hover:bg-foreground/[0.055]" : ""} ${off() ? "opacity-60" : ""}`}
        >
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
          <If when={description().length > 0 && !open()}>
            <Text class="text-[12px] leading-[18px] text-muted-foreground" style={{ numberOfLines: 2 }}>
              {description()}
            </Text>
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-1">
          <If when={expandable()}>
            <Button
              testID={`skill-more-${skillKey(props.skill)}`}
              accessibilityState={{ expanded: open() }}
              onPress={toggleOpen}
              style={{ borderCurve: "continuous" }}
              class={`h-7 flex-row items-center gap-1 rounded-[7px] px-2 ${open() ? FILL.selected : FILL.idle}`}
            >
              <Text class="text-[12px] font-medium text-muted-foreground">
                {open() ? t("skills.collapse") : t("skills.expand")}
              </Text>
              <FoldChevron open={open()} ms={160} />
            </Button>
          </If>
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
      </View>
      <If when={expandable()}>
        <Collapsible
          class="w-full"
          open={open()}
          reveal
          content={
            <View
              style={{ borderCurve: "continuous" }}
              class="mt-2 gap-2.5 rounded-[10px] border-[0.5px] border-hairline bg-foreground/[0.025] px-3 py-2.5"
            >
              <Text class="text-[12px] leading-[19px] text-foreground/80">
                {description()}
              </Text>
              <View class="flex-row flex-wrap items-center gap-1.5 border-t-[0.5px] border-hairline/70 pt-2">
                <MacButton
                  testID={`skill-read-${skillKey(props.skill)}`}
                  label={t("skills.viewMd")}
                  onPress={props.onRead}
                />
                <MacButton
                  label={t("skills.copyName")}
                  onPress={() => void Clipboard.writeText(name())}
                />
                <MacButton
                  label={off() ? t("skills.enable") : t("skills.disable")}
                  disabled={props.action.pending()}
                  onPress={() =>
                    void props.action.run(() => toggleSkillResult(skillKey(props.skill), off()), {
                      key: `toggle:${skillKey(props.skill)}`,
                      fallbackError: t("storeSettings.saveFailedShort"),
                    })
                  }
                />
              </View>
            </View>
          }
        >
          <View />
        </Collapsible>
      </If>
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
                {(s) => <SkillRow skill={s()} action={skillAction} onRead={() => void read(s())} />}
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
