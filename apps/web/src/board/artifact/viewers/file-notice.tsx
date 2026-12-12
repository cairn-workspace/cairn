import { FileText } from 'lucide-react';
import type { WorkspaceFileNotice } from '../../../api/workspace-file.js';
import { EmptyState } from '../../../components/empty-state.js';
import { useI18n } from '../../../i18n/provider.js';

/** Why a file from a conversation shows no contents: one sentence per reason, in the file panel and in the overlay. */
export const FILE_NOTICE: Record<WorkspaceFileNotice, string> = {
  gone: '这个文件已不在该步骤的工作区中',
  offline: '这台执行机已离线',
  unsupported: '这个文件无法预览',
  unavailable: '暂时无法打开这个文件',
};

/** A file that cannot be drawn can still be downloaded; a runner that is away can be asked again. */
export function noticeAction(
  notice: WorkspaceFileNotice,
  actions: { onDownload: () => void; onRetry: () => void },
): { label: string; onClick: () => void } | null {
  if (notice === 'unsupported') return { label: '下载', onClick: actions.onDownload };
  if (notice === 'offline' || notice === 'unavailable')
    return { label: '重试', onClick: actions.onRetry };
  return null;
}

export function FileNotice({
  notice,
  onDownload,
  onRetry,
}: {
  notice: WorkspaceFileNotice;
  onDownload: () => void;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const action = noticeAction(notice, { onDownload, onRetry });
  return (
    <EmptyState
      testId="workspace-file-notice"
      icon={FileText}
      title={t(FILE_NOTICE[notice])}
      {...(action === null ? {} : { action: { label: t(action.label), onClick: action.onClick } })}
      className="mt-[10vh]"
    />
  );
}
