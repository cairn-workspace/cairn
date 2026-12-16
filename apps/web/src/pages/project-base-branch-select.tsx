import { type ProjectRecord, projectBranchesResponseSchema } from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client.js';
import { useApiMutations } from '../api/hooks.js';
import { FilterPicker } from '../components/filter-picker.js';
import { SettingsFieldSlot } from '../components/settings-list.js';
import { toastError } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';

export function ProjectBaseBranchSelect({
  project,
  disabled = false,
}: {
  project: ProjectRecord;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const mutations = useApiMutations(project.teamId);
  const branches = useQuery({
    queryKey: [
      'project-branches',
      project.id,
      project.repoKind,
      project.githubRepo,
      project.localPath,
    ],
    queryFn: async () =>
      projectBranchesResponseSchema.parse(await api.get(`/api/projects/${project.id}/branches`)),
  });
  const defaultBranch = branches.data?.defaultBranch ?? null;
  const names = [...new Set(branches.data?.branches.map((branch) => branch.name) ?? [])].filter(
    (name) => name !== defaultBranch,
  );
  const selected = project.baseBranch ?? '';
  const picked = defaultBranch !== null && selected === defaultBranch ? '' : selected;
  const items = [
    {
      value: '',
      label: defaultBranch ? t('{branch}（默认）', { branch: defaultBranch }) : t('默认分支'),
      uncounted: true,
    },
    ...(picked !== '' && !names.includes(picked) ? [{ value: picked, label: picked }] : []),
    ...names.map((name) => ({ value: name, label: name })),
  ];
  return (
    <SettingsFieldSlot error={branches.isError ? t('读取失败') : null}>
      <FilterPicker
        options={items}
        value={picked}
        disabled={disabled || branches.data === undefined || mutations.patchProject.isPending}
        onPick={(value) =>
          mutations.patchProject.mutate(
            { id: project.id, body: { baseBranch: value || null } },
            { onError: (error) => toastError(t('保存失败，请重试。'), error) },
          )
        }
        label={t('目标分支')}
        placeholder={t('搜索分支')}
        noun={t('分支')}
        countLabel={(count) => t('{count} 个分支', { count })}
        triggerTestId="project-base-branch"
        triggerClassName="w-48"
      />
    </SettingsFieldSlot>
  );
}
