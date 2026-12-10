import type { ReactNode } from 'react';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { useI18n } from '../i18n/provider.js';

export interface CliSubscriptionDialogPrimaryAction {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  testId?: string;
}

export interface CliSubscriptionLabelField {
  id: string;
  testId: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}

export interface CliSubscriptionTokenField {
  id: string;
  testId: string;
  fieldLabel: string;
  intro: ReactNode;
  value: string;
  onChange: (value: string) => void;
  collapsedToggle?: {
    testId: string;
    label: string;
    onOpen: () => void;
  };
}

export function CliSubscriptionDialog({
  title,
  onClose,
  primary,
  topContent,
  introContent,
  alertMessage,
  labelField,
  tokenField,
  error = false,
}: {
  title: string;
  onClose: () => void;
  primary?: CliSubscriptionDialogPrimaryAction;
  topContent?: ReactNode;
  introContent?: ReactNode;
  alertMessage?: string | null;
  labelField?: CliSubscriptionLabelField;
  tokenField?: CliSubscriptionTokenField;
  error?: boolean;
}) {
  const { t } = useI18n();
  return (
    <DialogShell
      title={title}
      open
      onClose={onClose}
      size="s"
      footer={
        <FormActions
          className="pt-0"
          {...(primary !== undefined ? { primary } : {})}
          secondary={{ label: t('取消'), onClick: onClose }}
        />
      }
    >
      <FormStack className="max-w-none">
        {topContent}
        {alertMessage != null && alertMessage !== '' && (
          <p role="alert" className="m-0 text-ui text-content-secondary">
            {alertMessage}
          </p>
        )}
        {introContent}
        {labelField !== undefined && (
          <FormField label={labelField.label} htmlFor={labelField.id}>
            <Input
              className={FORM_CONTROL_CLS}
              id={labelField.id}
              data-testid={labelField.testId}
              value={labelField.value}
              onChange={(event) => labelField.onChange(event.target.value)}
            />
          </FormField>
        )}
        {tokenField !== undefined &&
          (tokenField.collapsedToggle !== undefined ? (
            <Button
              variant="link"
              size="sm"
              className="self-start px-0"
              data-testid={tokenField.collapsedToggle.testId}
              onClick={tokenField.collapsedToggle.onOpen}
            >
              {tokenField.collapsedToggle.label}
            </Button>
          ) : (
            <>
              {tokenField.intro}
              <FormField label={tokenField.fieldLabel} htmlFor={tokenField.id}>
                <Input
                  className={FORM_CONTROL_CLS}
                  id={tokenField.id}
                  data-testid={tokenField.testId}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={tokenField.value}
                  onChange={(event) => tokenField.onChange(event.target.value)}
                />
              </FormField>
            </>
          ))}
        {error && <p role="alert">{t('保存失败，请检查填写内容后重试。')}</p>}
      </FormStack>
    </DialogShell>
  );
}
