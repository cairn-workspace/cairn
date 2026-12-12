import type { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog';
import type { ReactNode } from 'react';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { useI18n } from '../i18n/provider.js';

// Every destructive confirmation (V42): the title asks the verb on the kind of thing, 「删除任务？」; the body names the
// thing in ink, then says what the action does in ink-2; the button repeats the verb. The verb is 删除, 移除 (a link to
// something that lives on elsewhere) or 撤销 (an access grant); a caller with another verb passes its `confirmLabel`.
interface DeleteConfirmProps {
  title: string;
  name: ReactNode;
  consequence: string;
  ariaLabel: string;
  open: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  confirmLabel?: string;
  pending?: boolean;
  error?: ReactNode;
  finalFocus?: AlertDialogPrimitive.Popup.Props['finalFocus'];
}

export function DeleteConfirm({
  title,
  name,
  consequence,
  ariaLabel,
  open,
  busy = false,
  onClose,
  onConfirm,
  confirmLabel,
  pending = false,
  error,
  finalFocus,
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
      finalFocus={finalFocus}
      footer={
        <AlertDialogActions
          cancelLabel={t('取消')}
          confirmLabel={confirmLabel ?? (busy ? t('删除中…') : t('删除'))}
          confirmDisabled={pending}
          busy={busy}
          onCancel={onClose}
          onConfirm={onConfirm}
        />
      }
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="delete-confirm-summary flex min-w-0 items-center gap-2 text-ui wrap-anywhere text-foreground">
          {name}
        </div>
        <p className="m-0 text-ui text-content-secondary">{consequence}</p>
        {error}
      </div>
    </AlertDialogShell>
  );
}
