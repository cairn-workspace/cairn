import { MAX_SKILL_FILE_BYTES, SKILL_ENTRY_FILE } from '@cairn/shared';
import { useEffect, useState } from 'react';
import { useApiMutations } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { FieldDescription, FieldError } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { Textarea } from '../components/ui/textarea.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { FORM_TEXTAREA_CLS } from './parts.js';
import { skillServerErrorCopy, validateSkillFields } from './skill-detail-view.js';

interface Fields {
  name: string;
  description: string;
  body: string;
}

export function SkillDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [fields, setFields] = useState<Fields>({ name: '', description: '', body: '' });
  const [error, setError] = useState<{ headline: string; detail: string } | null>(null);

  useEffect(() => {
    if (!open) {
      setFields({ name: '', description: '', body: '' });
      setError(null);
    }
  }, [open]);

  const validation = validateSkillFields(fields);
  const pending = mutations.createSkill.isPending;
  const submittable = validation.valid && !pending;
  const close = () => {
    if (!pending) onClose();
  };

  const submit = () => {
    if (!submittable) return;
    const body = {
      name: fields.name.trim(),
      description: fields.description.trim(),
      files: [{ path: SKILL_ENTRY_FILE, content: validation.entry }],
    };
    if (!live) {
      blockDemoWrite();
      onClose();
      return;
    }
    setError(null);
    mutations.createSkill.mutate(body, {
      onSuccess: onClose,
      onError: (err) => setError(skillServerErrorCopy(err, t)),
    });
  };

  return (
    <DialogShell
      title={t('新建技能')}
      open={open}
      busy={pending}
      onClose={close}
      size="m"
      footer={
        <FormActions
          className="pt-0"
          primary={{
            label: pending ? t('保存中…') : t('新建技能'),
            onClick: submit,
            disabled: !submittable,
          }}
          secondary={{ label: t('取消'), onClick: close, disabled: pending }}
        />
      }
    >
      <FormStack className="max-w-none">
        <FormField label={t('名称')} htmlFor="dlg-skill-name">
          <Input
            id="dlg-skill-name"
            className={FORM_CONTROL_CLS}
            autoComplete="off"
            spellCheck={false}
            disabled={pending}
            value={fields.name}
            onChange={(event) => setFields((f) => ({ ...f, name: event.target.value }))}
            placeholder="deploy-to-prod"
          />
          {validation.nameBad && (
            <FieldError>
              {t('名称须以字母或数字开头，只能含字母、数字、点、横杠、下划线，最长 64 字符。')}
            </FieldError>
          )}
        </FormField>
        <FormField label={t('描述')} htmlFor="dlg-skill-desc">
          <Input
            id="dlg-skill-desc"
            className={FORM_CONTROL_CLS}
            disabled={pending}
            value={fields.description}
            onChange={(event) => setFields((f) => ({ ...f, description: event.target.value }))}
            placeholder={t('这个技能做什么、什么时候用它。')}
          />
          {validation.roundTripBad && (
            <FieldError>
              {t('描述不要用引号整体包裹——保存时引号会被剥去，与表单值不一致。')}
            </FieldError>
          )}
        </FormField>
        <FormField label={t('SKILL.md 正文')} htmlFor="dlg-skill-body">
          <Textarea
            id="dlg-skill-body"
            className={`min-h-40 font-mono ${FORM_TEXTAREA_CLS}`}
            disabled={pending}
            value={fields.body}
            onChange={(event) => setFields((f) => ({ ...f, body: event.target.value }))}
          />
          <FieldDescription className="text-meta text-content-tertiary">
            {t('名称和描述由上方表单自动写入，这里只写正文。')}
          </FieldDescription>
          {validation.tooLarge && (
            <FieldError>
              {t('内容超出单文件上限（{limit} KB）。', {
                limit: Math.round(MAX_SKILL_FILE_BYTES / 1000),
              })}
            </FieldError>
          )}
        </FormField>
        {error !== null && (
          <FieldError title={error.detail !== '' ? error.detail : undefined}>
            {error.headline}
          </FieldError>
        )}
      </FormStack>
    </DialogShell>
  );
}
