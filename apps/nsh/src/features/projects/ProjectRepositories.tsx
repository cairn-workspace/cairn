import { LITERAL_TEXT } from "../../ui/literal-text";
import { fieldWidth } from "../../lib/phone";
import { signal, Text, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import type { CairnProject, ProjectRepository } from "../../api/types";
import { t, type I18nKey } from "../../i18n";
import { deviceName } from "../../lib/format";
import { normalizeGithubRepoInput } from "../../lib/git-settings";
import { repositoryKey, repositoryName, repositoryTitle, withDefault, withoutRepository } from "../../lib/project-repositories";
import { bootstrapData, browseProjectFolder } from "../../store/app-store";
import type { HostActionResult } from "../../store/app-store/state";
import { saveRepositories, saveRepositoriesResult } from "../../store/project-settings";
import { useFallibleAction } from "../../ui/fallible-action";
import { SHEET_INPUT } from "../../ui/fields";
import { BrandMark, Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { PopUpButton, SettingsIconBadge, SettingsPressRow, StatusBadge } from "../../ui/primitives";
import { FormSheet, RowMenuButton, SheetButton, SheetCard, SheetRow } from "../../ui/settings-parts";
import { GithubRepoField } from "./GithubRepoField";

const machines = () => bootstrapData()?.machines ?? [];

const KIND_KEYS: Record<"github" | "local", I18nKey> = {
  github: "projectRepos.kind.github",
  local: "projectRepos.kind.local",
};

function RepositoryRow(props: {
  repo: ProjectRepository;
  first: boolean;
  busy: boolean;
  onDefault: () => void;
  onRemove: () => void;
}) {
  const where = () => {
    const branch = props.repo.baseBranch?.trim() || t("projectRepos.defaultBranch");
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
        <StatusBadge label={t("projectRepos.defaultBadge")} tone="neutral" />
      </If>
      <If when={props.busy}>
        <View class="h-6 w-6 items-center justify-center">
          <Spinner size={13} />
        </View>
      </If>
      <If when={!props.busy}>
        <RowMenuButton
          testID={`project-repo-menu-${repositoryName(props.repo)}`}
          accessibilityLabel={t("projectRepos.actionsFor", { name: repositoryName(props.repo) })}
          menu={() => [
            { label: t("projectRepos.setDefault"), symbol: "checkmark.circle", disabled: props.first, onSelect: props.onDefault },
            { type: "separator" },
            { label: t("projectRepos.removeFromProject"), symbol: "trash", destructive: true, onSelect: props.onRemove },
          ]}
        />
      </If>
    </View>
  );
}

function AddRepositorySheet(props: {
  open: boolean;
  taken: readonly ProjectRepository[];
  onAdd: (repo: ProjectRepository) => Promise<HostActionResult>;
  onClose: () => void;
}) {
  const kind = signal<ProjectRepository["repoKind"]>("github");
  const target = signal("");
  const branch = signal("");
  const machineId = signal<string | null>(null);
  const addAction = useFallibleAction({ resetOn: () => [props.open, kind(), target(), branch(), machineId()] });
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
    if (already()) return t("projectRepos.alreadyAdded");
    return target().trim() && !repo() ? t("projectRepos.invalidTarget") : undefined;
  };
  const close = () => {
    for (const field of [target, branch]) field.set("");
    kind.set("github");
    machineId.set(null);
    addAction.clearError();
    props.onClose();
  };
  const submit = async () => {
    const next = repo();
    if (!next || already()) return;
    const added = await addAction.run(() => props.onAdd(next));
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
      title={t("projectRepos.addTitle")}
      confirm={t("projectRepos.addConfirm")}
      busy={addAction.pending()}
      disabled={!repo() || already()}
      error={addAction.error()}
      onDismissError={addAction.clearError}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("projectRepos.locationLabel")}>
          <PopUpButton
            testID="add-repo-kind"
            accessibilityLabel={t("projectRepos.locationLabel")}
            look="field"
            value={t(KIND_KEYS[kind()])}
            items={() =>
              (["github", "local"] as const).map((id) => ({
                label: t(KIND_KEYS[id]),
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
          <SheetRow label={t("projectRepos.computerLabel")}>
            <PopUpButton
              testID="add-repo-machine"
              accessibilityLabel={t("projectRepos.computerLabel")}
              look="field"
              value={deviceName(machine())}
              items={() =>
                machines().map((m) => ({ label: deviceName(m), checked: machine()?.id === m.id, onSelect: () => machineId.set(m.id) }))
              }
            />
          </SheetRow>
        </If>
        <If
          when={kind() === "github"}
          else={
            <SheetRow label={t("projectGit.folderLabel")} hint={hint()}>
              <View style={{ width: fieldWidth(280) }} class="flex-row items-center gap-1.5">
                <Input
                  {...LITERAL_TEXT} testID="add-repo-target"
                  autoFocus
                  value={target()}
                  onChange={(e) => target.set(e.value)}
                  onSubmit={() => void submit()}
                  placeholder="/Users/you/Code/project"
                  class={`${SHEET_INPUT} min-w-0 flex-1`}
                />
                <SheetButton testID="add-repo-browse" label={t("projectRepos.browse")} disabled={picking()} onPress={() => void browse()} />
              </View>
            </SheetRow>
          }
        >
          <View class="gap-2 border-b-[0.5px] border-hairline py-2.5">
            <View class="gap-0.5">
              <Text class="text-[13px] text-foreground">{t("projectRepos.repoLabel")}</Text>
              <If when={hint()}>
                <Text class="text-[12px] text-muted-foreground">{hint()}</Text>
              </If>
            </View>
            <GithubRepoField
              inputTestID="add-repo-target"
              autoFocus
              inCard
              accessibilityLabel={t("projectRepos.repoLabel")}
              value={target()}
              onChange={(v) => target.set(v)}
              onSubmit={() => void submit()}
              placeholder={t("projectRepos.repoPlaceholder")}
              wrong={Boolean(hint())}
            />
          </View>
        </If>
        <SheetRow label={t("projectGit.baseBranchLabel")} hint={t("projectRepos.optional")}>
          <Input
            {...LITERAL_TEXT} testID="add-repo-branch"
            value={branch()}
            onChange={(e) => branch.set(e.value)}
            onSubmit={() => void submit()}
            placeholder={t("projectRepos.branchPlaceholder")}
            class={SHEET_INPUT}
            style={{ width: fieldWidth(280) }}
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
      title: t("projectRepos.removeTitle", { project: props.project.name, repo: repositoryTitle(repo) }),
      description: t("projectRepos.removeDesc"),
      actions: [
        { id: "cancel", label: t("projectRepos.cancel"), role: "cancel" },
        { id: "remove", label: t("projectRepos.remove"), role: "destructive" },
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
          <Text class="text-[13px] text-foreground">{t("projectRepos.addTitle")}</Text>
          <Text class="text-[12px] text-muted-foreground">{t("projectRepos.addRowHint")}</Text>
        </View>
      </SettingsPressRow>
      <AddRepositorySheet
        open={adding()}
        taken={props.repositories}
        onAdd={(repo) => saveRepositoriesResult(props.project.id, [...props.repositories, repo])}
        onClose={() => adding.set(false)}
      />
    </View>
  );
}
