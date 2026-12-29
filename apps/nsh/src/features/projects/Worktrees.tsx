import { LITERAL_TEXT } from "../../ui/literal-text";
import { Clipboard, effect, linkedSignal, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import type { GitSettings, MachineWorktree } from "../../api/types";
import { t } from "../../i18n";
import { deviceName, formatBytes, formatRelativeAge } from "../../lib/format";
import { matchesGitQuery } from "../../lib/git-settings";
import { branchPrefixProblem, finishedWorktrees, splitBranch, whyKept, worktreeKey } from "../../lib/worktrees";
import { bootstrapData, settingsOpen, settingsQuery } from "../../store/app-store";
import { loadWorktrees, removeWorktreesResult, removingWorktrees, saveGitSettingsResult, worktrees, worktreesError, worktreesOpen } from "../../store/git-settings";
import { InlineError } from "../../ui/feedback";
import { FieldFrame } from "../../ui/fields";
import { Icon, MachineMark } from "../../ui/icons";
import { SkeletonRows, Spinner } from "../../ui/loading";
import { MacButton, SettingsGroup, SettingsPressRow, SettingsRow } from "../../ui/primitives";
import { EmptyState } from "../../ui/search-field";
import { RowMenuButton, ToggleSwitch } from "../../ui/settings-parts";
import { openTask } from "../../ui/task-menu";
import { BackButton } from "../../ui/top-bar";
import { TABULAR_STYLE } from "../../ui/typography-tokens";

const machineOf = (tree: MachineWorktree) => bootstrapData()?.machines.find((m) => m.id === tree.machineId);
const taskOf = (tree: MachineWorktree) => bootstrapData()?.todos.find((t) => t.id === tree.todoId);
const projectOf = (tree: MachineWorktree) => bootstrapData()?.projects.find((p) => p.id === tree.projectId);

function BranchPrefixRow(props: { settings: GitSettings }) {
  const initial = () => props.settings.branchPrefix?.trim() || "cairn";
  const draft = linkedSignal(initial);
  const saving = signal(false);
  const saveError = signal<{ message: string; value: string } | null>(null);
  const problem = () => (draft().trim() === initial() ? null : branchPrefixProblem(draft()));
  const save = async (override?: string) => {
    const next = (override ?? draft()).trim();
    if (saving() || next === initial() || branchPrefixProblem(next)) return;
    if (override !== undefined) draft.set(next);
    saving.set(true);
    saveError.set(null);
    const res = await saveGitSettingsResult({ branchPrefix: next });
    saving.set(false);
    if (!res.ok) saveError.set({ message: res.error, value: next });
  };
  return (
    <>
      <SettingsRow label={t("worktrees.prefixLabel")} problem={problem()} description={t("worktrees.prefixDesc", { prefix: draft().trim() || "cairn" })}>
        <FieldFrame width={200} class="pr-3">
          <Input
            {...LITERAL_TEXT} testID="git-branch-prefix"
            accessibilityLabel={t("worktrees.prefixLabel")}
            placeholder="cairn"
            value={draft()}
            onChange={(e) => {
              draft.set(e.value);
              saveError.set(null);
            }}
            onSubmit={() => void save()}
            onBlur={() => void save()}
            class="h-7 min-w-0 flex-1 text-[13px] text-foreground"
          />
          <If when={saving()}>
            <Spinner size={12} />
          </If>
        </FieldFrame>
      </SettingsRow>
      <If when={saveError()}>
        {(err) => (
          <InlineError
            testID="git-branch-prefix-error"
            compact
            class="mb-2"
            message={err().message}
            onRetry={() => void save(err().value)}
            onDismiss={() => {
              saveError.set(null);
              draft.set(initial());
            }}
          />
        )}
      </If>
    </>
  );
}

export function WorktreeSettings(props: { settings: GitSettings }) {
  const autoArchivePending = signal(false);
  const autoArchiveError = signal<{ message: string; next: boolean } | null>(null);
  effect(() => {
    if (props.settings) untracked(() => void loadWorktrees());
  });
  const updateAutoArchive = async (autoArchiveMerged: boolean) => {
    if (autoArchivePending()) return;
    autoArchivePending.set(true);
    autoArchiveError.set(null);
    const res = await saveGitSettingsResult({ autoArchiveMerged });
    autoArchivePending.set(false);
    if (!res.ok) autoArchiveError.set({ message: res.error, next: autoArchiveMerged });
  };
  return (
    <SettingsGroup title={t("worktrees.groupTitle")}>
      <BranchPrefixRow settings={props.settings} />
      <If when={props.settings.autoArchiveMerged !== undefined}>
        <SettingsRow label={t("worktrees.autoArchiveLabel")} description={t("worktrees.autoArchiveDesc")}>
          <ToggleSwitch
            testID="git-auto-archive"
            accessibilityLabel={t("worktrees.autoArchiveLabel")}
            checked={Boolean(props.settings.autoArchiveMerged)}
            disabled={autoArchivePending()}
            onChange={(autoArchiveMerged) => void updateAutoArchive(autoArchiveMerged)}
          />
        </SettingsRow>
        <If when={autoArchiveError()}>
          {(err) => (
            <InlineError
              testID="git-auto-archive-error"
              compact
              class="mb-2"
              message={err().message}
              onRetry={() => void updateAutoArchive(err().next)}
              onDismiss={() => autoArchiveError.set(null)}
            />
          )}
        </If>
      </If>
      <SettingsPressRow testID="git-worktrees-open" last onPress={() => worktreesOpen.set(true)}>
        <Text class="flex-1 text-[13px] text-foreground">{t("worktrees.allTitle")}</Text>
        <Text class="text-[13px] text-muted-foreground" style={TABULAR_STYLE}>{worktrees() ? String(worktrees()!.length) : ""}</Text>
        <Icon name="chevron-right" size={16} tone="muted" />
      </SettingsPressRow>
    </SettingsGroup>
  );
}

const removeError = signal<{ message: string; failedTrees: readonly MachineWorktree[] } | null>(null);

async function runRemove(trees: readonly MachineWorktree[]) {
  if (removingWorktrees().size > 0) return;
  removeError.set(null);
  const res = await removeWorktreesResult(trees);
  if (!res.ok) removeError.set({ message: res.error, failedTrees: res.failedTrees });
}

async function confirmRemove(trees: readonly MachineWorktree[]) {
  if (removingWorktrees().size > 0) return;
  const one = trees.length === 1 ? trees[0]! : null;
  const answer = await AlertDialog.show({
    title: one ? t("worktrees.removeOneTitle", { name: splitBranch(one.branch).name }) : t("worktrees.removeManyTitle", { count: trees.length }),
    description: one?.onlyHere
      ? t("worktrees.removeOnlyHereDesc")
      : t("worktrees.removeCleanDesc", { pronoun: one ? t("worktrees.removeOnePronoun") : t("worktrees.removeManyPronoun") }),
    actions: [
      { id: "cancel", label: t("worktrees.cancel"), role: "cancel" },
      { id: "remove", label: t("worktrees.remove"), role: "destructive" },
    ],
  });
  if (answer.action === "remove") await runRemove(trees);
}

function WorktreeRow(props: { tree: MachineWorktree; last: boolean }) {
  const name = () => splitBranch(props.tree.branch);
  const kept = () => whyKept(props.tree, machineOf(props.tree));
  const removing = () => removingWorktrees().has(worktreeKey(props.tree));
  const facts = () =>
    [
      kept() ?? (props.tree.lastUsedAt ? t("worktrees.lastUsed", { age: formatRelativeAge(props.tree.lastUsedAt) }) : ""),
      props.tree.onlyHere && t("worktrees.unpushedChanges"),
      taskOf(props.tree)?.title,
    ]
      .filter(Boolean)
      .join(" · ");
  const menu = () => {
    const task = taskOf(props.tree);
    return [
      task && {
        label: t("worktrees.openTask"),
        symbol: "bubble.left" as const,
        onSelect: () => {
          openTask(task);
          settingsOpen.set(false);
        },
      },
      { label: t("worktrees.copyBranch"), symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(props.tree.branch) },
      { type: "separator" },
      {
        label: kept() ? t("worktrees.removeKept", { reason: kept() ?? "" }) : t("worktrees.removeEllipsis"),
        symbol: "trash",
        destructive: true,
        disabled: Boolean(kept()),
        onSelect: () => void confirmRemove([props.tree]),
      },
    ];
  };
  return (
    <View testID={`worktree-${props.tree.id}`} class={`min-h-[52px] flex-row items-center gap-3 py-2 ${props.last ? "" : "border-b-[0.5px] border-hairline"}`}>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {name().lead}
          <Text class="font-medium text-foreground">{name().name}</Text>
        </Text>
        <View class="flex-row items-center gap-1.5">
          <MachineMark machine={machineOf(props.tree)} size={14} />
          <Text class="min-w-0 shrink text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {[deviceName(machineOf(props.tree)), facts()].filter(Boolean).join(" · ")}
          </Text>
        </View>
      </View>
      <If when={props.tree.sizeBytes}>
        {(size) => <Text class="shrink-0 text-[12px] text-muted-foreground" style={TABULAR_STYLE}>{formatBytes(size())}</Text>}
      </If>
      <If when={removing()}>
        <View class="h-6 w-6 items-center justify-center">
          <Spinner size={13} />
        </View>
      </If>
      <If when={!removing()}>
        <RowMenuButton testID={`worktree-menu-${props.tree.id}`} accessibilityLabel={t("worktrees.actionsFor", { branch: props.tree.branch })} menu={menu} />
      </If>
    </View>
  );
}

function closeWorktrees() {
  settingsQuery.set("");
  removeError.set(null);
  worktreesOpen.set(false);
}

export function AllWorktrees() {
  const busy = signal(false);
  const shown = () =>
    (worktrees() ?? []).filter((t) =>
      matchesGitQuery(settingsQuery(), [t.branch, projectOf(t)?.name, taskOf(t)?.title, machineOf(t) && deviceName(machineOf(t))]),
    );
  const finished = () => finishedWorktrees(worktrees() ?? [], bootstrapData()?.machines ?? []);
  const groups = () => {
    const byProject = new Map<string, MachineWorktree[]>();
    for (const tree of shown()) {
      const name = projectOf(tree)?.name ?? t("worktrees.otherGroup");
      byProject.set(name, [...(byProject.get(name) ?? []), tree]);
    }
    return [...byProject].map(([name, trees]) => ({
      name,
      trees: trees.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)),
      size: trees.reduce((sum, t) => sum + (t.sizeBytes ?? 0), 0),
    }));
  };
  return (
    <View testID="git-worktrees" class="gap-4">
      <View class="flex-row items-center gap-2.5">
        <BackButton testID="git-worktrees-back" label="Git" onPress={closeWorktrees} />
        <Text class="flex-1 text-[14px] font-semibold text-foreground">{t("worktrees.allTitle")}</Text>
        <If when={finished().length > 0}>
          <MacButton
            testID="git-worktrees-clean"
            label={t("worktrees.removeFinished", { count: finished().length })}
            busy={busy()}
            onPress={() => {
              if (busy() || removingWorktrees().size > 0) return;
              busy.set(true);
              void confirmRemove(finished()).finally(() => busy.set(false));
            }}
          />
        </If>
      </View>
      <If when={removeError()}>
        {(err) => (
          <InlineError
            testID="git-worktrees-remove-error"
            message={err().message}
            onRetry={() => {
              if (busy() || removingWorktrees().size > 0) return;
              busy.set(true);
              void runRemove(err().failedTrees).finally(() => busy.set(false));
            }}
            onDismiss={() => removeError.set(null)}
          />
        )}
      </If>
      <If when={!worktrees() && !worktreesError()}>
        <SettingsGroup>
          <SkeletonRows inGroup count={4} label={t("worktrees.loading")} />
        </SettingsGroup>
      </If>
      <If when={worktreesError()}>
        <SettingsGroup>
          <EmptyState title={t("worktrees.loadError")} detail={worktreesError()} action={{ label: t("worktrees.retry"), onPress: () => void loadWorktrees() }} />
        </SettingsGroup>
      </If>
      <If when={worktrees() && !worktreesError() && shown().length === 0}>
        <SettingsGroup>
          <EmptyState
            title={worktrees()!.length > 0 ? t("worktrees.emptyMatchTitle") : t("worktrees.emptyTitle")}
            detail={worktrees()!.length > 0 ? undefined : t("worktrees.emptyDetail")}
          />
        </SettingsGroup>
      </If>
      <Each of={groups()} key={(g) => g.name}>
        {(group) => (
          <SettingsGroup title={group().name} note={group().size > 0 ? formatBytes(group().size) : undefined}>
            <Each of={group().trees} key={worktreeKey}>
              {(tree, index) => <WorktreeRow tree={tree()} last={index() === group().trees.length - 1} />}
            </Each>
          </SettingsGroup>
        )}
      </Each>
    </View>
  );
}
