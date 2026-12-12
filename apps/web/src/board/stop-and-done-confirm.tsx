import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { useI18n } from '../i18n/provider.js';

export function StopAndDoneConfirm({
  open,
  busy = false,
  onClose,
  onConfirm,
}: {
  open: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const handleClose = () => {
    if (!busy) onClose();
  };
  return (
    <AlertDialogShell
      title={t('停止并标记完成？')}
      ariaLabel={t('停止并标记完成')}
      open={open}
      busy={busy}
      onClose={handleClose}
      footer={
        <AlertDialogActions
          cancelLabel={t('取消')}
          confirmLabel={busy ? t('停止中…') : t('停止并完成')}
          busy={busy}
          onCancel={handleClose}
          onConfirm={onConfirm}
        />
      }
    >
      <p className="m-0 text-ui text-foreground">
        {t('正在运行的工作会被停止，任务随即标记为完成。')}
      </p>
    </AlertDialogShell>
  );
}
