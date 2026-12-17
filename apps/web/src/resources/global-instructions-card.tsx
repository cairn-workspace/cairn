import type { GlobalInstructionConflict, TeamGlobalInstructionsRecord } from '@cairn/shared';
import { FileText } from 'lucide-react';
import { useState } from 'react';
import { useApiMutations, useTeamGlobalInstructions } from '../api/hooks.js';
import { relativeTime } from '../board/rel-time.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { useMachineNameOf } from '../components/machine-label.js';
import { SettingsCard } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';

type EditorMode = { kind: 'edit' } | { kind: 'custom'; conflict: GlobalInstructionConflict };

function byteLengthOf(text: string | null | undefined): number {
  if (!text) return 0;
  return new TextEncoder().encode(text).length;
}

export function GlobalInstructionsCard({
  teamId,
  live,
}: {
  teamId: string | undefined;
  live: boolean;
}) {
  const { t } = useI18n();
  const machineNameOf = useMachineNameOf();
  const giQ = useTeamGlobalInstructions(teamId, live);
  const mutations = useApiMutations(teamId);
  const [editorMode, setEditorMode] = useState<EditorMode | null>(null);
  const [draft, setDraft] = useState('');

  if (live && giQ.isError) return null;

  const record: TeamGlobalInstructionsRecord | undefined = giQ.data;
  const content = record?.content ?? null;
  const conflicts = record?.conflicts ?? [];
  const canonicalBytes = byteLengthOf(content);
  const busy =
    mutations.updateGlobalInstructions.isPending ||
    mutations.resolveGlobalInstructionsConflict.isPending;

  const openEdit = () => {
    setDraft(content ?? '');
    setEditorMode({ kind: 'edit' });
  };

  const openCustomMerge = (conflict: GlobalInstructionConflict) => {
    const merged = [content ?? '', `\n<!-- ${conflict.machineName} -->\n${conflict.content}`]
      .filter(Boolean)
      .join('\n');
    setDraft(merged);
    setEditorMode({ kind: 'custom', conflict });
  };

  const resolveConflict = (
    conflict: GlobalInstructionConflict,
    resolution: 'keep_canonical' | 'use_machine',
  ) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.resolveGlobalInstructionsConflict.mutate(
      { resolution, conflictId: conflict.id },
      {
        onSuccess: () => toastSuccess(t('已解决该设备指令冲突')),
        onError: (err) => toastError(t('解决全局指令冲突失败，请重试。'), err),
      },
    );
  };

  const saveEditor = () => {
    if (editorMode === null) return;
    if (!live) {
      blockDemoWrite();
      return;
    }
    if (editorMode.kind === 'edit') {
      mutations.updateGlobalInstructions.mutate(draft, {
        onSuccess: () => {
          toastSuccess(t('已更新全局指令'));
          setEditorMode(null);
        },
        onError: (err) => toastError(t('全局指令保存失败，请重试。'), err),
      });
      return;
    }
    mutations.resolveGlobalInstructionsConflict.mutate(
      {
        resolution: 'custom',
        conflictId: editorMode.conflict.id,
        customContent: draft,
      },
      {
        onSuccess: () => {
          toastSuccess(t('已解决该设备指令冲突'));
          setEditorMode(null);
        },
        onError: (err) => toastError(t('全局指令保存失败，请重试。'), err),
      },
    );
  };

  return (
    <div className="mb-4" data-testid="global-instructions-card">
      <SettingsCard>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <FileText aria-hidden className="size-4 flex-none text-content-secondary" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-ui font-medium text-foreground">
                  {t('全局指令 (AGENTS.md)')}
                </span>
                {conflicts.length > 0 ? (
                  <Badge variant="destructive" data-testid="global-instructions-conflict-badge">
                    {t('{count} 处冲突待处理', { count: conflicts.length })}
                  </Badge>
                ) : content !== null ? (
                  <Badge variant="secondary" data-testid="global-instructions-synced-badge">
                    {t('已保护同步')}
                  </Badge>
                ) : null}
              </div>
              <div
                className="mt-0.5 text-caption text-content-secondary"
                data-testid="global-instructions-meta"
              >
                {content !== null
                  ? [
                      t('{bytes} 字节', { bytes: canonicalBytes }),
                      ...(record?.updatedAt ? [relativeTime(record.updatedAt, Date.now(), t)] : []),
                    ].join(' · ')
                  : t('尚未设置')}
              </div>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            data-testid="global-instructions-edit-btn"
            disabled={giQ.isPending}
            onClick={openEdit}
          >
            {content === null ? t('新建全局指令') : t('编辑指令')}
          </Button>
        </div>

        {conflicts.length > 0 && (
          <div
            className="flex flex-col gap-3 px-4 pb-3"
            data-testid="global-instructions-conflicts"
          >
            {conflicts.map((c) => {
              const conflictBytes = byteLengthOf(c.content);
              const machineName = machineNameOf(c.machineId, c.machineName);
              return (
                <div
                  key={c.id}
                  data-testid={`gi-conflict-${c.machineId}`}
                  className="flex flex-col gap-3 rounded-(--radius-card) bg-card p-3 inset-ring-1 inset-ring-border"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="text-ui font-medium text-foreground">{machineName}</span>
                      {c.sourcePath && (
                        <code className={CODE_PILL_CLS} title={c.sourcePath}>
                          {truncateMiddle(c.sourcePath, 36)}
                        </code>
                      )}
                    </div>
                    <span className="text-caption text-content-secondary">
                      {relativeTime(c.detectedAt, Date.now(), t)}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <div className="flex min-w-0 flex-col gap-1">
                      <span className="text-caption font-medium text-content-secondary">
                        {t('团队规范版本 ({bytes} 字节)', { bytes: canonicalBytes })}
                      </span>
                      <pre className="m-0 max-h-36 overflow-y-auto rounded-(--radius-control) bg-group p-2 font-mono text-code whitespace-pre-wrap break-words text-foreground">
                        {(content ?? '').slice(0, 600)}
                      </pre>
                    </div>
                    <div className="flex min-w-0 flex-col gap-1">
                      <span className="text-caption font-medium text-content-secondary">
                        {t('{name} 本机版本 ({bytes} 字节)', {
                          name: machineName,
                          bytes: conflictBytes,
                        })}
                      </span>
                      <pre className="m-0 max-h-36 overflow-y-auto rounded-(--radius-control) bg-group p-2 font-mono text-code whitespace-pre-wrap break-words text-foreground">
                        {c.content.slice(0, 600)}
                      </pre>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busy}
                      data-testid={`gi-resolve-keep-${c.machineId}`}
                      onClick={() => resolveConflict(c, 'keep_canonical')}
                    >
                      {t('采用团队规范版本')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      data-testid={`gi-resolve-use-${c.machineId}`}
                      onClick={() => resolveConflict(c, 'use_machine')}
                    >
                      {t('采用 {name} 的版本', { name: machineName })}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      data-testid={`gi-resolve-custom-${c.machineId}`}
                      onClick={() => openCustomMerge(c)}
                    >
                      {t('手动合并…')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SettingsCard>

      {editorMode !== null && (
        <DialogShell
          open
          size="l"
          busy={busy}
          title={editorMode.kind === 'custom' ? t('手动合并全局指令') : t('编辑全局指令')}
          subtitle={t(
            '所有已安装 Harness 将通过软链自动共享此处的内容（保存前会自动备份原文件）。',
          )}
          onClose={() => {
            if (!busy) setEditorMode(null);
          }}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                className={DIALOG_BUTTON}
                disabled={busy}
                onClick={() => setEditorMode(null)}
              >
                {t('取消')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                className={DIALOG_BUTTON}
                disabled={busy || draft.trim() === ''}
                data-testid="gi-editor-save"
                onClick={saveEditor}
              >
                {busy ? t('保存中…') : t('保存并推送')}
              </Button>
            </div>
          }
        >
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t('输入全局 AGENTS.md 指令内容…')}
            aria-label={t('编辑全局指令')}
            data-testid="gi-editor-textarea"
            className="min-h-64 font-mono text-code"
          />
        </DialogShell>
      )}
    </div>
  );
}
