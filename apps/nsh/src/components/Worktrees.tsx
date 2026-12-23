import { Clipboard, effect, linkedSignal, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import type { GitSettings, MachineWorktree } from "../api/types";
import { deviceName, formatBytes, formatRelativeAge } from "../lib/format";
import { matchesGitQuery } from "../lib/git-settings";
import { branchPrefixProblem, finishedWorktrees, splitBranch, whyKept, worktreeKey } from "../lib/worktrees";
import { bootstrapData, openNativeMenu, settingsOpen, settingsQuery } from "../store/app-store";
import { loadWorktrees, removeWorktrees, removingWorktrees, saveGitSettings, worktrees, worktreesError, worktreesOpen } from "../store/git-settings";
import { FieldFrame } from "../ui/fields";
import { Icon, MachineMark } from "../ui/icons";
import { SkeletonRows, Spinner } from "../ui/loading";
import { MacButton, SettingsGroup, SettingsPressRow, SettingsRow } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { RowMenuButton, ToggleSwitch } from "../ui/settings-parts";
import { openTask } from "../ui/task-menu";
import { BackButton } from "../ui/top-bar";

const machineOf = (tree: MachineWorktree) => bootstrapData()?.machines.find((m) => m.id === tree.machineId);
const taskOf = (tree: MachineWorktree) => bootstrapData()?.todos.find((t) => t.id === tree.todoId);
const projectOf = (tree: MachineWorktree) => bootstrapData()?.projects.find((p) => p.id === tree.projectId);

function BranchPrefixRow(props: { settings: GitSettings }) {
  const initial = () => props.settings.branchPrefix?.trim() || "cairn";
  const draft = linkedSignal(initial);
  const problem = () => (draft().trim() === initial() ? null : branchPrefixProblem(draft()));
  let sending: string | null = null;
  const save = async () => {
    const next = draft().trim();
    if (next === sending || next === initial() || problem()) return;
    sending = next;
    const saved = await saveGitSettings({ branchPrefix: next });
    sending = null;
    if (!saved) draft.set(initial());
  };
  return (
    <SettingsRow label="分支前缀" problem={problem()} description={`新任务的分支叫 ${draft().trim() || "cairn"}/task-…，已有的分支不变。`}>
      <FieldFrame width={200} class="pr-3">
        <Input
          testID="git-branch-prefix"
          accessibilityLabel="分支前缀"
          placeholder="cairn"
          value={draft()}
          onChange={(e) => draft.set(e.value)}
          onSubmit={() => void save()}
          onBlur={() => void save()}
          class="h-7 min-w-0 flex-1 text-[13px] text-foreground"
        />
      </FieldFrame>
    </SettingsRow>
  );
}

export function WorktreeSettings(props: { settings: GitSettings }) {
  effect(() => {
    if (props.settings) untracked(() => void loadWorktrees());
  });
  return (
    <SettingsGroup title="工作树">
      <BranchPrefixRow settings={props.settings} />
      <If when={props.settings.autoArchiveMerged !== undefined}>
        <SettingsRow label="合并后自动归档" description="PR 合并后，归档没有未提交改动的工作树。">
          <ToggleSwitch
            testID="git-auto-archive"
            accessibilityLabel="合并后自动归档"
            checked={Boolean(props.settings.autoArchiveMerged)}
            onChange={(autoArchiveMerged) => void saveGitSettings({ autoArchiveMerged })}
          />
        </SettingsRow>
      </If>
      <SettingsPressRow testID="git-worktrees-open" last onPress={() => worktreesOpen.set(true)}>
        <Text class="flex-1 text-[13px] text-foreground">全部工作树</Text>
        <Text class="text-[13px] text-muted-foreground">{worktrees() ? String(worktrees()!.length) : ""}</Text>
        <Icon name="chevron-right" size={16} tone="muted" />
      </SettingsPressRow>
    </SettingsGroup>
  );
}

async function confirmRemove(trees: readonly MachineWorktree[]) {
  const one = trees.length === 1 ? trees[0]! : null;
  const answer = await AlertDialog.show({
    title: one ? `移除工作树「${splitBranch(one.branch).name}」？` : `移除 ${trees.length} 个用完的工作树？`,
    description: one?.onlyHere
      ? "这里有还没推送的改动，只存在这台电脑上，移除后找不回来。"
      : `从电脑上删掉${one ? "这份" : "这些"}代码，腾出磁盘空间。改动已经推送，任务和对话都保留。`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "remove", label: "移除", role: "destructive" },
    ],
  });
  if (answer.action === "remove") await removeWorktrees(trees);
}

function WorktreeRow(props: { tree: MachineWorktree; last: boolean }) {
  const name = () => splitBranch(props.tree.branch);
  const kept = () => whyKept(props.tree, machineOf(props.tree));
  const removing = () => removingWorktrees().has(worktreeKey(props.tree));
  const facts = () =>
    [
      kept() ?? (props.tree.lastUsedAt ? `${formatRelativeAge(props.tree.lastUsedAt)}用过` : ""),
      props.tree.onlyHere && "有没推送的改动",
      taskOf(props.tree)?.title,
    ]
      .filter(Boolean)
      .join(" · ");
  const menu = () => {
    const task = taskOf(props.tree);
    openNativeMenu([
      task && {
        label: "打开任务",
        symbol: "bubble.left" as const,
        onSelect: () => {
          openTask(task);
          settingsOpen.set(false);
        },
      },
      { label: "复制分支名", symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(props.tree.branch) },
      { type: "separator" },
      {
        label: kept() ? `移除（${kept()}）` : "移除…",
        symbol: "trash",
        destructive: true,
        disabled: Boolean(kept()),
        onSelect: () => void confirmRemove([props.tree]),
      },
    ]);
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
        {(size) => <Text class="shrink-0 text-[12px] text-muted-foreground">{formatBytes(size())}</Text>}
      </If>
      <If when={removing()}>
        <View class="h-6 w-6 items-center justify-center">
          <Spinner size={13} />
        </View>
      </If>
      <If when={!removing()}>
        <RowMenuButton testID={`worktree-menu-${props.tree.id}`} accessibilityLabel={`${props.tree.branch} 的操作`} onPress={menu} />
      </If>
    </View>
  );
}

function closeWorktrees() {
  settingsQuery.set("");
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
      const name = projectOf(tree)?.name ?? "其他";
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
        <Text class="flex-1 text-[14px] font-semibold text-foreground">全部工作树</Text>
        <If when={finished().length > 0}>
          <MacButton
            testID="git-worktrees-clean"
            label={`移除 ${finished().length} 个用完的…`}
            busy={busy()}
            onPress={() => {
              busy.set(true);
              void confirmRemove(finished()).finally(() => busy.set(false));
            }}
          />
        </If>
      </View>
      <If when={!worktrees() && !worktreesError()}>
        <SettingsGroup>
          <SkeletonRows inGroup count={4} label="正在读取各台电脑上的工作树" />
        </SettingsGroup>
      </If>
      <If when={worktreesError()}>
        <SettingsGroup>
          <EmptyState title="工作树没有加载出来" detail={worktreesError()} action={{ label: "重试", onPress: () => void loadWorktrees() }} />
        </SettingsGroup>
      </If>
      <If when={worktrees() && !worktreesError() && shown().length === 0}>
        <SettingsGroup>
          <EmptyState
            title={worktrees()!.length > 0 ? "没有匹配的工作树" : "还没有工作树"}
            detail={worktrees()!.length > 0 ? undefined : "任务开工时会在电脑上建一份代码，出现在这里。"}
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
