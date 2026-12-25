import { Clipboard, effect, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { CairnSkill } from "../api/types";
import { SKILL_ARCHIVE_AFTER_DAYS } from "../../../../packages/shared/src/records/skill";
import { isBootstrapPending } from "../lib/async-list-state";
import { groupSkillsBySource } from "../lib/settings-presenters";
import {
  addSkill,
  archivedSkills,
  bootstrapData,
  bringBackSkill,
  browseProjectFolder,
  loadArchivedSkills,
  connectionState,
  openGlobalInstructions,
  openNativeMenu,
  readSkill,
  removeSkill,
  settingsQuery,
  toggleSkill,
} from "../store/app-store";
import { confirmed } from "../ui/confirm";
import { SkeletonRows } from "../ui/loading";
import { MacButton, SettingsGroup, SettingsIconBadge, SettingsRow } from "../ui/primitives";
import { SHEET_INPUT } from "../ui/fields";
import { FormSheet, RowMenuButton, SectionHeader, SheetCard, SheetRow } from "../ui/settings-parts";
import { AppScroll } from "../ui/app-scroll";

export const importSkillOpen = signal(false);

const TWO_LINES = 200;

const textUnits = (text: string) => [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);

const skillKey = (s: CairnSkill) => s.id ?? s.name ?? "";

function SkillRow(props: { skill: CairnSkill; onRead: () => void }) {
  const open = signal(false);
  const name = () => props.skill.name ?? "";
  const description = () => (props.skill.description ?? "").trim();
  const off = () => props.skill.enabled === false;
  const confirmRemove = async () => {
    const sure = await confirmed({
      title: `移除技能「${name()}」？`,
      description: "新对话不再使用它，文件移到 Cairn 那台电脑的废纸篓。",
      action: "移除",
    });
    if (sure) await removeSkill(skillKey(props.skill));
  };
  return (
    <View
      testID={`skill-row-${skillKey(props.skill)}`}
      class="flex-row items-start gap-3 border-b-[0.5px] border-hairline py-2.5 last:border-b-0"
    >
      <View class={`min-w-0 flex-1 gap-0.5 ${off() ? "opacity-60" : ""}`}>
        <Text class="text-body font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {off() ? `${name()}（已停用）` : name()}
        </Text>
        <If when={description().length > 0}>
          <Text class="text-note leading-[17px] text-muted-foreground" style={{ numberOfLines: open() ? 0 : 2 }}>
            {description()}
          </Text>
        </If>
        <If when={textUnits(description()) > TWO_LINES}>
          <Button
            testID={`skill-more-${skillKey(props.skill)}`}
            onPress={() => open.update((v) => !v)}
            class="self-start rounded-mark hover:opacity-70"
          >
            <Text class="text-note font-medium text-foreground">{open() ? "收起" : "展开"}</Text>
          </Button>
        </If>
      </View>
      <RowMenuButton
        testID={`skill-menu-${skillKey(props.skill)}`}
        accessibilityLabel={`${name()} 的操作`}
        onPress={() =>
          openNativeMenu([
            { label: "查看 SKILL.md", symbol: "doc.text", onSelect: props.onRead },
            { label: "复制名称", symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(name()) },
            {
              label: off() ? "启用" : "停用",
              symbol: off() ? "checkmark.circle" : "pause.circle",
              onSelect: () => void toggleSkill(skillKey(props.skill), off()),
            },
            { type: "separator" },
            { label: "移除", symbol: "trash", destructive: true, onSelect: () => void confirmRemove() },
          ])
        }
      />
    </View>
  );
}

function ImportSkillSheet() {
  const source = signal("");
  const busy = signal(false);
  const close = () => {
    source.set("");
    importSkillOpen.set(false);
  };
  const submit = async () => {
    const raw = source().trim();
    busy.set(true);
    const added = await addSkill(/^https?:\/\//.test(raw) ? { url: raw } : { localPath: raw });
    busy.set(false);
    if (added) close();
  };
  return (
    <FormSheet
      testID="skill-sheet"
      open={importSkillOpen()}
      icon={<SettingsIconBadge icon="layers" size={24} />}
      title="导入技能"
      confirm={busy() ? "导入中…" : "导入"}
      busy={busy()}
      disabled={source().trim().length === 0}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="来源" hint="GitHub 链接，或包含 SKILL.md 的文件夹">
          <View class="flex-row items-center gap-1.5">
            <Input
              testID="skill-source"
              autoFocus
              value={source()}
              onChange={(e) => source.set(e.value)}
              placeholder="https://github.com/…"
              class={SHEET_INPUT}
              style={{ width: 200 }}
            />
            <MacButton
              label="浏览"
              accessibilityLabel="选择文件夹"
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
  const matches = (s: { name?: string; description?: string | null }) =>
    `${s.name ?? ""} ${s.description ?? ""}`.toLowerCase().includes(settingsQuery().trim().toLowerCase());
  const shown = () => (bootstrapData()?.skills ?? []).filter(matches);
  const archived = () => archivedSkills().filter(matches);
  effect(() => {
    untracked(() => void loadArchivedSkills());
  });
  const groups = () => groupSkillsBySource(shown());
  const read = async (skill: CairnSkill) => {
    const text = await readSkill(skillKey(skill));
    if (text !== null) reading.set({ name: skill.name ?? "", text });
  };
  return (
    <View testID="settings-skills-section" class="gap-5">
      <If when={!settingsQuery().trim()}>
        <SettingsGroup>
          <SettingsRow label="全局指令" description="AGENTS.md，每个任务都会先读到">
            <MacButton testID="instructions-edit" label="编辑…" onPress={() => void openGlobalInstructions()} />
          </SettingsRow>
        </SettingsGroup>
      </If>
      <If when={shown().length === 0 && isBootstrapPending(connectionState(), bootstrapData() !== null)}>
        <View testID="skills-loading" class="px-2 py-2">
          <SkeletonRows count={3} label="正在加载技能…" />
        </View>
      </If>
      <If when={shown().length === 0 && archived().length === 0 && !isBootstrapPending(connectionState(), bootstrapData() !== null)}>
        <Text class="py-10 text-center text-body text-muted-foreground">
          {settingsQuery().trim() ? "没有匹配的技能" : "还没有安装技能"}
        </Text>
      </If>
      <Each of={groups()} key={(g) => g.key}>
        {(g) => (
          <View>
            <SectionHeader title={g().title} detail={`${g().items.length} 个技能`} />
            <SettingsGroup>
              <Each of={g().items} key={skillKey}>
                {(s) => <SkillRow skill={s()} onRead={() => void read(s())} />}
              </Each>
            </SettingsGroup>
          </View>
        )}
      </Each>
      <If when={archived().length > 0}>
        <View testID="archived-skills">
          <SectionHeader title="已归档" detail={`${SKILL_ARCHIVE_AFTER_DAYS} 天没用过的技能会自动归档`} />
          <SettingsGroup>
            <Each of={archived()} key={(s) => s.id}>
              {(s) => (
                <SettingsRow label={s().name} description={s().description ?? undefined}>
                  <MacButton testID={`skill-restore-${s().id}`} label="恢复" onPress={() => void bringBackSkill(s())} />
                </SettingsRow>
              )}
            </Each>
          </SettingsGroup>
        </View>
      </If>
      <ImportSkillSheet />
      <FormSheet
        testID="skill-reader"
        open={reading() !== null}
        width={600}
        icon={<SettingsIconBadge icon="layers" size={24} />}
        title={reading()?.name ?? ""}
        confirm="复制全文"
        onConfirm={() => void Clipboard.writeText(reading()?.text ?? "")}
        onClose={() => reading.set(null)}
      >
        <AppScroll class="h-[360px] rounded-card bg-card" contentClass="p-3.5">
          <Text class="font-mono text-note leading-[18px] text-foreground" style={{ userSelect: "text" }}>
            {reading()?.text ?? ""}
          </Text>
        </AppScroll>
      </FormSheet>
    </View>
  );
}
