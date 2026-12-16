import { PROJECT_GOAL_MAX, PROJECT_INSTRUCTIONS_MAX, type ProjectRecord } from '@cairn/shared';
import { useState } from 'react';
import { usePatchProject } from '../api/hooks.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';

const FIELDS = {
  instructions: {
    max: PROJECT_INSTRUCTIONS_MAX,
    label: '项目说明',
    placeholder: '例如：仓库内容用英文；改动后运行 pnpm lint；不要 force push。',
    failed: '项目说明保存失败，请重试。',
  },
  shipInstruction: {
    max: PROJECT_INSTRUCTIONS_MAX,
    label: '合并方式',
    placeholder:
      '留空时按默认方式：提交改动，变基到最新的目标分支并解决冲突，重新运行相关测试，再合并进目标分支；目标分支拒绝推送时，推送任务分支并创建 PR，说明原因。',
    failed: '合并方式保存失败，请重试。',
  },
  description: {
    max: PROJECT_GOAL_MAX,
    label: '想做什么',
    placeholder: '可选。写下这个项目的目标，Coordinator 拆任务时会参考。',
    failed: '保存失败，请重试。',
  },
} as const;

export function ProjectInstructionsField({
  project,
  teamId,
  testId,
  field = 'instructions',
  disabled = false,
  textareaClassName = 'min-h-28 w-full',
}: {
  project: Pick<ProjectRecord, 'id' | 'instructions' | 'description' | 'shipInstruction'>;
  teamId: string | undefined;
  testId?: string;
  field?: keyof typeof FIELDS;
  disabled?: boolean;
  textareaClassName?: string;
}) {
  const { t } = useI18n();
  const patchProject = usePatchProject(teamId);
  const [draft, setDraft] = useState<string | null>(null);
  const copy = FIELDS[field];
  const saved = project[field] ?? '';
  const value = draft ?? saved;
  // Commits on blur like every settings field; a failed save keeps the draft and says so.
  const commit = () => {
    if (disabled || draft === null || draft === saved || patchProject.isPending) return;
    const next = draft.trim();
    patchProject.mutate(
      { id: project.id, body: { [field]: next === '' ? null : next } },
      {
        onSuccess: () => setDraft((current) => (current === draft ? null : current)),
        onError: (error) => toastError(t(copy.failed), error),
      },
    );
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Textarea
        aria-label={t(copy.label)}
        data-testid={testId}
        className={textareaClassName}
        disabled={disabled}
        maxLength={copy.max}
        placeholder={t(copy.placeholder)}
        value={value}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
      />
      <span className="self-end text-caption tabular-nums text-content-secondary">
        {`${value.length.toLocaleString('en')} / ${copy.max.toLocaleString('en')}`}
      </span>
    </div>
  );
}
