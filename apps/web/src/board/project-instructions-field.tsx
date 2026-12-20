import { PROJECT_GOAL_MAX, PROJECT_INSTRUCTIONS_MAX, type ProjectRecord } from '@cairn/shared';
import { cn } from 'cn';
import { useState } from 'react';
import { usePatchProject } from '../api/hooks.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON } from '../components/ui/dialog-shell.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';

const FIELDS = {
  instructions: {
    max: PROJECT_INSTRUCTIONS_MAX,
    label: '项目说明',
    placeholder: '例如：仓库内容用英文；改动后运行 pnpm lint；不要 force push。',
    failed: '项目说明保存失败，请重试。',
    saved: '已保存项目说明',
  },
  shipInstruction: {
    max: PROJECT_INSTRUCTIONS_MAX,
    label: '合并方式',
    placeholder:
      '留空时按默认方式：提交改动，变基到最新的目标分支并解决冲突，重新运行相关测试，再合并进目标分支；目标分支拒绝推送时，推送任务分支并创建 PR，说明原因。',
    failed: '合并方式保存失败，请重试。',
    saved: '已保存',
  },
  description: {
    max: PROJECT_GOAL_MAX,
    label: '想做什么',
    placeholder: '可选。写下这个项目的目标，Coordinator 拆任务时会参考。',
    failed: '保存失败，请重试。',
    saved: '已保存',
  },
} as const;

export function ProjectInstructionsField({
  project,
  teamId,
  testId,
  field = 'instructions',
  disabled = false,
  confirmActions = false,
  textareaClassName = 'min-h-28 w-full',
}: {
  project: Pick<ProjectRecord, 'id' | 'instructions' | 'description' | 'shipInstruction'>;
  teamId: string | undefined;
  testId?: string;
  field?: keyof typeof FIELDS;
  disabled?: boolean;
  confirmActions?: boolean;
  textareaClassName?: string;
}) {
  const { t } = useI18n();
  const patchProject = usePatchProject(teamId);
  const [draft, setDraft] = useState<string | null>(null);
  const copy = FIELDS[field];
  const saved = project[field] ?? '';
  const value = draft ?? saved;
  const dirty = draft !== null && draft !== saved;
  const commit = () => {
    if (disabled || !dirty || patchProject.isPending) return;
    const submitted = draft;
    const next = submitted.trim();
    patchProject.mutate(
      { id: project.id, body: { [field]: next === '' ? null : next } },
      {
        onSuccess: () => {
          setDraft((current) => (current === submitted ? null : current));
          if (confirmActions) toastSuccess(t(copy.saved));
        },
        onError: (error) => toastError(t(copy.failed), error),
      },
    );
  };
  const cancel = () => {
    if (patchProject.isPending) return;
    setDraft(null);
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Textarea
        aria-label={t(copy.label)}
        data-testid={testId}
        className={cn('resize-none', textareaClassName)}
        disabled={disabled}
        maxLength={copy.max}
        placeholder={t(copy.placeholder)}
        value={value}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={confirmActions ? undefined : commit}
        onKeyDown={(event) => {
          if (!confirmActions || isImeComposing(event)) return;
          if (event.key === 'Escape' && dirty) {
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }
        }}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className={cn(
            'text-caption tabular-nums text-content-secondary',
            (!confirmActions || !dirty) && 'ml-auto',
          )}
        >
          {`${value.length.toLocaleString('en')} / ${copy.max.toLocaleString('en')}`}
        </span>
        {confirmActions && dirty && !disabled && (
          <div className="flex items-center gap-2" data-testid="project-instructions-actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className={DIALOG_BUTTON}
              disabled={patchProject.isPending}
              data-testid="project-instructions-cancel"
              onClick={cancel}
            >
              {t('取消')}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              className={DIALOG_BUTTON}
              disabled={patchProject.isPending}
              data-testid="project-instructions-save"
              onClick={commit}
            >
              {patchProject.isPending ? t('保存中…') : t('保存')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
