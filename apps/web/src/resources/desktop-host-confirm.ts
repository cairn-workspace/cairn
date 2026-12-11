import type { TFunc } from '../i18n/translate.js';

export interface HostChangeCopy {
  title: string;
  note: string;
  confirmLabel: string;
}

// The one dialog that moves the app to another host: short, one primary action.
export function hostChangeCopy(t: TFunc): HostChangeCopy {
  return {
    title: t('更换主机'),
    note: t('应用会重启并打开所选主机，项目和对话留在各自的主机上。'),
    confirmLabel: t('更换'),
  };
}
