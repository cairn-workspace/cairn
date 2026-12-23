import { signal, Text, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import type { CairnProject, ProjectRepository } from "../api/types";
import { deviceName } from "../lib/format";
import { normalizeGithubRepoInput } from "../lib/git-settings";
import { repositoryKey, repositoryName, repositoryTitle, withDefault, withoutRepository } from "../lib/project-repositories";
import { bootstrapData, browseProjectFolder, openNativeMenu } from "../store/app-store";
import { saveRepositories } from "../store/project-settings";
import { SHEET_INPUT } from "../ui/fields";
import { BrandMark, Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { PopUpButton, SettingsIconBadge, SettingsPressRow, StatusBadge } from "../ui/primitives";
import { FormSheet, RowMenuButton, SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";

const machines = () => bootstrapData()?.machines ?? [];

const KINDS = { github: "GitHub 仓库", local: "电脑上的文件夹" } as const;

function RepositoryRow(props: {
  repo: ProjectRepository;
  first: boolean;
  busy: boolean;
  onDefault: () => void;
  onRemove: () => void;
}) {
  const where = () => {
    const branch = props.repo.baseBranch?.trim() || "默认分支";
    if (props.repo.repoKind === "github") return `GitHub · ${branch}`;
    const machine = machines().find((m) => m.id === props.repo.localMachineId);
    return [repositoryName(props.repo), machine && deviceName(machine), branch].filter(Boolean).join(" · ");
  };
  return (
    <View testID={`project-repo-${repositoryName(props.repo)}`} class="min-h-[52px] flex-row items-center gap-3 border-b-[0.5px] border-hairline py-2">
      <View class="h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-foreground/[0.06]">
        <If when={props.repo.repoKind === "github"}>
          <BrandMark vendor="github" size={16} />
        </If>
        <If when={props.repo.repoKind !== "github"}>
          <Icon name="folder" size={16} tone="fg" />
        </If>
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {repositoryTitle(props.repo)}
        </Text>
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {where()}
        </Text>
      </View>
      <If when={props.first}>
        <StatusBadge label="默认" tone="neutral" />
      </If>
      <If when={props.busy}>
        <View class="h-6 w-6 items-center justify-center">
          <Spinner size={13} />
        </View>
      </If>
      <If when={!props.busy}>
        <RowMenuButton
          testID={`project-repo-menu-${repositoryName(props.repo)}`}
          accessibilityLabel={`${repositoryName(props.repo)} 的操作`}
          onPress={() =>
            openNativeMenu([
              { label: "设为默认", symbol: "checkmark.circle", disabled: props.first, onSelect: props.onDefault },
              { type: "separator" },
              { label: "从项目移除…", symbol: "trash", destructive: true, onSelect: props.onRemove },
            ])
          }
        />
      </If>
    </View>
  );
}

function AddRepositorySheet(props: {
  open: boolean;
  taken: readonly ProjectRepository[];
  onAdd: (repo: ProjectRepository) => Promise<boolean>;
  onClose: () => void;
}) {
  const kind = signal<ProjectRepository["repoKind"]>("github");
  const target = signal("");
  const branch = signal("");
  const machineId = signal<string | null>(null);
  const saving = signal(false);
  const picking = signal(false);
  const machine = () => machines().find((m) => m.id === machineId()) ?? machines().find((m) => m.online) ?? machines()[0];
  const repo = (): ProjectRepository | null => {
    const baseBranch = branch().trim() || null;
    if (kind() === "github") {
      const githubRepo = normalizeGithubRepoInput(target());
      return githubRepo ? { repoKind: "github", githubRepo, baseBranch } : null;
    }
    const localPath = target().trim();
    return localPath ? { repoKind: "local", localPath, localMachineId: machine()?.id ?? null, baseBranch } : null;
  };
  const already = () => {
    const next = repo();
    return Boolean(next && props.taken.some((r) => repositoryKey(r) === repositoryKey(next)));
  };
  const hint = () => {
    if (already()) return "已经在这个项目里";
    return target().trim() && !repo() ? "写成 owner/repo 或仓库链接" : undefined;
  };
  const close = () => {
    for (const field of [target, branch]) field.set("");
    kind.set("github");
    machineId.set(null);
    props.onClose();
  };
  const submit = async () => {
    const next = repo();
    if (!next || already() || saving()) return;
    saving.set(true);
    const added = await props.onAdd(next);
    saving.set(false);
    if (added) close();
  };
  const browse = async () => {
    picking.set(true);
    const path = await browseProjectFolder();
    picking.set(false);
    if (path) target.set(path);
  };
  return (
    <FormSheet
      testID="add-repo-sheet"
      open={props.open}
      icon={<SettingsIconBadge icon="git-branch" size={24} />}
      title="添加仓库"
      confirm="添加"
      busy={saving()}
      disabled={!repo() || already()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="代码位置">
          <PopUpButton
            testID="add-repo-kind"
            accessibilityLabel="代码位置"
            look="field"
            value={KINDS[kind()]}
            items={() =>
              (["github", "local"] as const).map((id) => ({
                label: KINDS[id],
                checked: kind() === id,
                onSelect: () => {
                  kind.set(id);
                  target.set("");
                },
              }))
            }
          />
        </SheetRow>
        <If when={kind() === "local" && machines().length > 1}>
          <SheetRow label="电脑">
            <PopUpButton
              testID="add-repo-machine"
              accessibilityLabel="电脑"
              look="field"
              value={deviceName(machine())}
              items={() =>
                machines().map((m) => ({ label: deviceName(m), checked: machine()?.id === m.id, onSelect: () => machineId.set(m.id) }))
              }
            />
          </SheetRow>
        </If>
        <SheetRow label={kind() === "github" ? "仓库" : "文件夹"} hint={hint()}>
          <View style={{ width: 280 }} class="flex-row items-center gap-1.5">
            <Input
              testID="add-repo-target"
              autoFocus
              value={target()}
              onChange={(e) => target.set(e.value)}
              onSubmit={() => void submit()}
              placeholder={kind() === "github" ? "owner/repo 或仓库链接" : "/Users/you/Code/project"}
              class={`${SHEET_INPUT} min-w-0 flex-1`}
            />
            <If when={kind() === "local"}>
              <SheetButton testID="add-repo-browse" label="选择…" disabled={picking()} onPress={() => void browse()} />
            </If>
          </View>
        </SheetRow>
        <SheetRow label="目标分支" hint="可选">
          <Input
            testID="add-repo-branch"
            value={branch()}
            onChange={(e) => branch.set(e.value)}
            onSubmit={() => void submit()}
            placeholder="仓库的默认分支"
            class={SHEET_INPUT}
            style={{ width: 280 }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

export function ProjectRepositories(props: { project: CairnProject; repositories: readonly ProjectRepository[] }) {
  const adding = signal(false);
  const changing = signal<string | null>(null);
  const change = async (key: string, next: ProjectRepository[]) => {
    changing.set(key);
    try {
      await saveRepositories(props.project.id, next);
    } finally {
      changing.set(null);
    }
  };
  const remove = async (repo: ProjectRepository) => {
    const answer = await AlertDialog.show({
      title: `从「${props.project.name}」移除 ${repositoryTitle(repo)}？`,
      description: "以后的任务不再用到它。仓库本身和已有的任务都保留。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "remove", label: "移除", role: "destructive" },
      ],
    });
    if (answer.action === "remove") await change(repositoryKey(repo), withoutRepository(props.repositories, repositoryKey(repo)));
  };
  return (
    <View testID="project-repositories">
      <Each of={props.repositories} key={repositoryKey}>
        {(repo, index) => (
          <RepositoryRow
            repo={repo()}
            first={index() === 0}
            busy={changing() === repositoryKey(repo())}
            onDefault={() => void change(repositoryKey(repo()), withDefault(props.repositories, repositoryKey(repo())))}
            onRemove={() => void remove(repo())}
          />
        )}
      </Each>
      <SettingsPressRow testID="project-repo-add" last onPress={() => adding.set(true)}>
        <View class="h-7 w-7 items-center justify-center">
          <Icon name="plus" size={16} tone="muted" />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[13px] text-foreground">添加仓库</Text>
          <Text class="text-[12px] text-muted-foreground">一个任务可以用到这里所有的仓库，没说明时在默认仓库里做。</Text>
        </View>
      </SettingsPressRow>
      <AddRepositorySheet
        open={adding()}
        taken={props.repositories}
        onAdd={(repo) => saveRepositories(props.project.id, [...props.repositories, repo])}
        onClose={() => adding.set(false)}
      />
    </View>
  );
}
