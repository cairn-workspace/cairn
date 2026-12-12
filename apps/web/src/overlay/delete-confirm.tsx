import type { ReactNode } from 'react';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { useI18n } from '../i18n/provider.js';

interface DeleteConfirmProps {
  title: string;
  summary: ReactNode;
  ariaLabel: string;
  open: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteConfirm({
  title,
  summary,
  ariaLabel,
  open,
  busy = false,
  onClose,
  onConfirm,
}: DeleteConfirmProps) {
  const { t } = useI18n();
  return (
    <AlertDialogShell
      title={title}
      ariaLabel={ariaLabel}
      open={open}
      busy={busy}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <AlertDialogActions
          cancelLabel={t('取消')}
          confirmLabel={busy ? t('删除中…') : t('删除')}
          busy={busy}
          onCancel={onClose}
          onConfirm={onConfirm}
        />
      }
    >
      <div className="delete-confirm-summary flex min-w-0 items-center gap-2 text-ui text-foreground">
        {summary}
      </div>
    </AlertDialogShell>
  );
}
