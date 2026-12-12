import type { TFunc } from '../i18n/translate.js';

export interface HostChangeCopy {
  title: string;
  note: string;
  moveNote: string;
  hasDataNote: string;
  confirmLabel: string;
}

// The one dialog that moves the app to another host: short, one primary action. The note line says what 更换 does:
// connect, or (from this computer to a new host by its pairing link) move this computer's data there first, or, when
// that host already has data, connect only.
export function hostChangeCopy(t: TFunc): HostChangeCopy {
  return {
    title: t('更换主机'),
    note: t('应用会重启并打开所选主机，项目和对话留在各自的主机上。'),
    moveNote: t('新主机尚无数据时，本机的项目和对话会搬到新主机，这台电脑改为它的执行机。'),
    hasDataNote: t('新主机已有数据，本机的项目和对话留在本机，只连接新主机。'),
    confirmLabel: t('更换'),
  };
}
