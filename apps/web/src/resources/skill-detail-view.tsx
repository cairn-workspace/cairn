import {
  MAX_SKILL_FILE_BYTES,
  SKILL_DIR_NAME_RE,
  SKILL_ENTRY_FILE,
  type SkillSourceStatus,
} from '@cairn/shared';
import {
  buildSkillEntry,
  parseSkillFrontmatter,
  splitSkillEntry,
} from '@cairn/shared/skill-frontmatter';
import { useQueryClient } from '@tanstack/react-query';
import { Folder, MoreHorizontal } from 'lucide-react';
import { useContext, useEffect, useState } from 'react';
import { ApiError } from '../api/client.js';
import { useApiMutations, useSkillDetail, useSkillFile } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useMediaQuery } from '../board/use-narrow.js';
import { BackButton } from '../components/back-button.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../components/form-layout.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { InfoTip } from '../components/info-tip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SettingsCard } from '../components/settings-list.js';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { FieldError } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { EmbeddedShell } from '../pages/shell.js';
import { GithubMark } from './mcp-connector-icon.js';
import { FORM_TEXTAREA_CLS } from './parts.js';

export interface SkillDetailItem {
  name: string;
  description: string;
  computerName?: string;
  source?: SkillSourceStatus;
}

export function skillSourceMarks(
  source: SkillSourceStatus | undefined,
  t: (s: string) => string,
): string[] {
  if (source === undefined) return [];
  return [
    ...(source.updateAvailable ? [t('有更新')] : []),
    ...(source.modified ? [t('已修改')] : []),
  ];
}

function SkillSourceLine({ source }: { source: SkillSourceStatus }) {
  const { t } = useI18n();
  const cls = 'flex min-w-0 items-center gap-1 text-ui text-content-secondary';
  if (source.kind === 'localPath') {
    return (
      <span className={cls}>
        <Folder aria-hidden className="size-4 flex-none" />
        {t('本地导入')}
      </span>
    );
  }
  const parts = (
    <>
      <span className="flex flex-none" aria-hidden>
        <GithubMark size={16} />
      </span>
      <span className="sr-only">GitHub</span>
      <span className="min-w-0 truncate">{source.repo}</span>
    </>
  );
  return source.url === undefined ? (
    <span className={cls}>{parts}</span>
  ) : (
    <a
      href={source.url}
      target="_blank"
      rel="noreferrer"
      translate="no"
      data-testid="skill-detail-source"
      className={`${cls} underline-offset-4 hover:text-foreground hover:underline`}
    >
      {parts}
    </a>
  );
}

interface Fields {
  name: string;
  description: string;
  body: string;
}

export function SkillBodyFieldErrors({
  tooLarge,
  error,
  limitKb,
}: {
  tooLarge: boolean;
  error: { headline: string; detail: string } | null;
  limitKb: number;
}) {
  const { t } = useI18n();
  return (
    <>
      {tooLarge && (
        <FieldError>{t('内容超出单文件上限（{limit} KB）。', { limit: limitKb })}</FieldError>
      )}
      {error !== null && (
        <FieldError title={error.detail !== '' ? error.detail : undefined}>
          {error.headline}
        </FieldError>
      )}
    </>
  );
}

export function skillServerErrorCopy(
  err: unknown,
  t: (s: string) => string,
): { headline: string; detail: string } {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      return {
        headline: t('同名技能已存在——请更换名称，或从列表打开它编辑。'),
        detail: err.message,
      };
    }
    if (err.status === 404) {
      return { headline: t('该技能已不存在——可能刚被移动或删除。'), detail: err.message };
    }
    if (err.status === 400) {
      return { headline: t('内容未通过校验。'), detail: err.message };
    }
    return { headline: t('保存失败，请重试。'), detail: err.message };
  }
  return { headline: t('保存失败，请重试。'), detail: '' };
}

export function validateSkillFields(fields: Fields | null) {
  const entry =
    fields === null
      ? ''
      : buildSkillEntry(fields.name.trim(), fields.description.trim(), fields.body);
  const entryBytes = new TextEncoder().encode(entry).length;
  const nameBad = fields !== null && fields.name !== '' && !SKILL_DIR_NAME_RE.test(fields.name);
  const tooLarge = fields !== null && entryBytes > MAX_SKILL_FILE_BYTES;
  const roundTripBad =
    fields !== null &&
    fields.name.trim() !== '' &&
    fields.description.trim() !== '' &&
    (() => {
      const fm = parseSkillFrontmatter(entry);
      return fm.name !== fields.name.trim() || fm.description !== fields.description.trim();
    })();
  const valid =
    fields !== null &&
    fields.name.trim() !== '' &&
    !nameBad &&
    fields.description.trim() !== '' &&
    !tooLarge &&
    !roundTripBad;
  return { entry, nameBad, tooLarge, roundTripBad, valid };
}

export function SkillDetailView({
  skillId,
  skill,
  onBack,
  onRenamed,
  onRequestDelete,
}: {
  skillId: string;
  skill?: SkillDetailItem;
  onBack: () => void;
  onRenamed: (nextId: string) => void;
  onRequestDelete: (target: { id: string; name: string }) => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const qc = useQueryClient();
  const shell = useContext(EmbeddedShell);
  const setBreadcrumbTail = shell?.setBreadcrumbTail;
  const narrowSettings = useMediaQuery('(max-width: 767px)');

  const [activeFile, setActiveFile] = useState(SKILL_ENTRY_FILE);
  const [editing, setEditing] = useState(false);
  const [fields, setFields] = useState<Fields | null>(null);
  const [error, setError] = useState<{ headline: string; detail: string } | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);

  const displayName = skill?.name ?? skillId;

  useEffect(() => {
    setBreadcrumbTail?.({ label: displayName, onBack });
    return () => setBreadcrumbTail?.(null);
  }, [displayName, onBack, setBreadcrumbTail]);

  useEffect(() => {
    setActiveFile(SKILL_ENTRY_FILE);
    setEditing(false);
    setFields(null);
    setError(null);
  }, [skillId]);

  const detailQ = useSkillDetail(teamId, skillId, live);
  const entryQ = useSkillFile(teamId, skillId, live, SKILL_ENTRY_FILE);
  const fileQ = useSkillFile(teamId, skillId, live && activeFile !== SKILL_ENTRY_FILE, activeFile);
  const computerName = live ? detailQ.data?.computerName : skill?.computerName;
  const isComputer = computerName !== undefined;
  const source = live ? detailQ.data?.source : skill?.source;
  const kindKnown = !live || detailQ.isSuccess;

  useEffect(() => {
    if (editing) return;
    if (!live) {
      setFields({
        name: skill?.name ?? skillId,
        description: skill?.description ?? '',
        body: '',
      });
      return;
    }
    if (entryQ.data === undefined) return;
    const split = splitSkillEntry(entryQ.data.content);
    setFields({
      name: split.name ?? skill?.name ?? skillId,
      description: split.description ?? skill?.description ?? '',
      body: split.body,
    });
  }, [editing, live, skillId, skill?.name, skill?.description, entryQ.data]);

  useEffect(() => {
    const err = entryQ.error ?? detailQ.error ?? fileQ.error;
    if (!(err instanceof ApiError)) return;
    if (err.status === 404) {
      void qc.invalidateQueries({ queryKey: ['skills'] });
    }
    setError(skillServerErrorCopy(err, t));
  }, [entryQ.error, detailQ.error, fileQ.error, qc, t]);

  const validation = validateSkillFields(fields);
  const submittable = validation.valid && !mutations.updateSkill.isPending;
  const fileNames = live
    ? [
        SKILL_ENTRY_FILE,
        ...(detailQ.data?.fileNames ?? []).filter((name) => name !== SKILL_ENTRY_FILE),
      ]
    : [SKILL_ENTRY_FILE];
  const shownContent = activeFile === SKILL_ENTRY_FILE ? entryQ.data?.content : fileQ.data?.content;
  const missingError = error !== null && fields === null;

  const startEdit = () => {
    if (fields === null) return;
    setError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    if (live && entryQ.data !== undefined) {
      const split = splitSkillEntry(entryQ.data.content);
      setFields({
        name: split.name ?? skill?.name ?? skillId,
        description: split.description ?? skill?.description ?? '',
        body: split.body,
      });
    }
    setError(null);
    setEditing(false);
  };

  const saveEdit = () => {
    if (fields === null || !submittable) return;
    const body = {
      name: fields.name.trim(),
      description: fields.description.trim(),
      files: [{ path: SKILL_ENTRY_FILE, content: validation.entry }],
    };
    if (!live) {
      blockDemoWrite();
      setEditing(false);
      return;
    }
    setError(null);
    mutations.updateSkill.mutate(
      { id: skillId, body },
      {
        onSuccess: (updated) => {
          setActiveFile(SKILL_ENTRY_FILE);
          setEditing(false);
          if (updated.id !== skillId) onRenamed(updated.id);
        },
        onError: (err) => {
          if (err instanceof ApiError && err.status === 404) {
            void qc.invalidateQueries({ queryKey: ['skills'] });
          }
          setError(skillServerErrorCopy(err, t));
        },
      },
    );
  };

  const updateFromSource = (replaceModified: boolean) => {
    if (!live) {
      setConfirmOverwrite(false);
      blockDemoWrite();
      return;
    }
    mutations.refreshSkill.mutate(
      { id: skillId, replaceModified },
      {
        onSuccess: () => {
          setConfirmOverwrite(false);
          setActiveFile(SKILL_ENTRY_FILE);
          toastSuccess(t('已更新到来源的最新版本'));
        },
        onError: (err) => {
          if (
            err instanceof ApiError &&
            err.status === 409 &&
            (err.data as { code?: unknown } | undefined)?.code === 'skill_modified'
          ) {
            markErrorSurfaced(err);
            setConfirmOverwrite(true);
            return;
          }
          toastError(t('更新技能失败，请重试。'), err);
        },
      },
    );
  };

  const requestUpdate = () => {
    if (source?.modified === true || source?.localChangesUnknown === true) {
      setConfirmOverwrite(true);
      return;
    }
    updateFromSource(false);
  };

  const copyToCairn = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.importSkill.mutate(
      { computerSkillId: skillId },
      {
        onSuccess: () => {
          toastSuccess(t('已复制为 Cairn 技能'));
        },
        onError: (err) => {
          toastError(t('复制技能失败，请重试。'), err);
        },
      },
    );
  };

  const emptyBodyNode = (
    <div
      data-testid="skill-empty-body"
      className="rounded-(--radius-control) bg-group px-3.5 py-3 text-ui text-content-secondary"
    >
      {!isComputer && fields !== null
        ? t('当前尚未编写正文内容，点击右上角「编辑」补充执行步骤。')
        : t('此技能暂未包含正文说明。')}
    </div>
  );

  const renderedBody = (() => {
    if (missingError) {
      return (
        <SettingsCard className="p-4">
          <FormStack className="max-w-none">
            <FieldError title={error.detail !== '' ? error.detail : undefined}>
              {error.headline}
            </FieldError>
            <div>
              <Button variant="secondary" size="sm" onClick={onBack}>
                {t('返回技能列表')}
              </Button>
            </div>
          </FormStack>
        </SettingsCard>
      );
    }
    if (fields === null || (live && activeFile !== SKILL_ENTRY_FILE && fileQ.isPending)) {
      return (
        <SettingsCard className="p-4">
          <p className="m-0 text-ui text-content-secondary">{t('正在读取 SKILL.md…')}</p>
        </SettingsCard>
      );
    }
    if (!live) {
      return (
        <SettingsCard className="p-4">
          <div data-testid="skill-detail-doc">{emptyBodyNode}</div>
        </SettingsCard>
      );
    }
    if (activeFile === SKILL_ENTRY_FILE && shownContent !== undefined) {
      const split = splitSkillEntry(shownContent);
      const bodyText = split.body.trim();
      return (
        <SettingsCard className="p-4">
          <div data-testid="skill-detail-doc">
            {bodyText !== '' ? <ChatMarkdown text={split.body} /> : emptyBodyNode}
          </div>
        </SettingsCard>
      );
    }
    if (shownContent !== undefined && activeFile.endsWith('.md')) {
      return (
        <SettingsCard className="p-4">
          <div data-testid="skill-detail-doc">
            <ChatMarkdown text={shownContent} />
          </div>
        </SettingsCard>
      );
    }
    return (
      <SettingsCard className="p-4">
        <div data-testid="skill-detail-doc">
          <pre
            translate="no"
            className="m-0 overflow-x-auto font-mono text-code whitespace-pre-wrap text-foreground"
          >
            {shownContent ?? ''}
          </pre>
        </div>
      </SettingsCard>
    );
  })();

  return (
    <div data-testid="skill-detail-view" className="mt-2 flex flex-col gap-4">
      {(setBreadcrumbTail === undefined || narrowSettings) && (
        <BackButton label={t('技能')} onClick={onBack} />
      )}

      <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-start md:justify-between">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="m-0 truncate text-title font-title text-foreground">{displayName}</h2>
            {isComputer && (
              <Badge variant="secondary">{t('来自 {name}', { name: computerName })}</Badge>
            )}
            {source !== undefined && <SkillSourceLine source={source} />}
            {isComputer && (
              <InfoTip
                info={t(
                  '这个技能在 {name} 的技能文件夹里，Cairn 不会改写它；复制为 Cairn 技能后可编辑。',
                  {
                    name: computerName,
                  },
                )}
              />
            )}
          </div>
          {!editing && (fields?.description ?? skill?.description ?? '') !== '' && (
            <p className="m-0 text-ui text-content-secondary">
              {fields?.description ?? skill?.description}
            </p>
          )}
        </div>
        {!missingError && kindKnown && (
          <div className="flex flex-none items-center justify-end gap-2">
            {isComputer ? (
              <Button
                variant="primary"
                size="sm"
                data-testid="skill-copy-to-cairn"
                className="max-sm:h-11 pointer-coarse:h-11"
                disabled={mutations.importSkill.isPending}
                onClick={copyToCairn}
              >
                {t('复制为 Cairn 技能')}
              </Button>
            ) : editing ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  className="max-sm:h-11 pointer-coarse:h-11"
                  onClick={cancelEdit}
                >
                  {t('取消')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="max-sm:h-11 pointer-coarse:h-11"
                  disabled={!submittable}
                  onClick={saveEdit}
                >
                  {t('保存')}
                </Button>
              </>
            ) : fields !== null ? (
              <>
                {source?.updateAvailable === true && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="skill-detail-update"
                    className="max-sm:h-11 pointer-coarse:h-11"
                    disabled={mutations.refreshSkill.isPending}
                    onClick={requestUpdate}
                  >
                    {t('更新')}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="skill-detail-edit"
                  className="max-sm:h-11 pointer-coarse:h-11"
                  onClick={startEdit}
                >
                  {t('编辑')}
                </Button>
                <DropdownMenu>
                  <IconTooltip
                    label={t('更多操作')}
                    trigger={
                      <DropdownMenuTrigger
                        render={
                          <Button
                            variant="secondary"
                            size="icon-sm"
                            data-testid="skill-detail-more"
                            aria-label={t('更多操作')}
                            className="max-sm:size-11 pointer-coarse:size-11"
                          />
                        }
                      />
                    }
                  >
                    <MoreHorizontal aria-hidden className="size-4" />
                  </IconTooltip>
                  <KeyedMenuContent align="end">
                    <KeyedMenuItem
                      shortcut="D"
                      variant="destructive"
                      data-testid="skill-detail-delete"
                      onClick={() => onRequestDelete({ id: skillId, name: displayName })}
                    >
                      {t('删除')}
                    </KeyedMenuItem>
                  </KeyedMenuContent>
                </DropdownMenu>
              </>
            ) : null}
          </div>
        )}
      </div>

      {!editing && !missingError && fileNames.length > 1 && (
        <div className="max-w-full overflow-x-auto">
          {fileNames.length <= 4 ? (
            <SegmentedTabs
              value={activeFile}
              onChange={setActiveFile}
              options={fileNames.map((name) => ({ value: name, label: name }))}
            />
          ) : (
            <Select
              value={activeFile}
              onValueChange={(next) => next !== null && setActiveFile(next)}
            >
              <SelectTrigger className={FORM_CONTROL_CLS}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {fileNames.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}

      {editing && fields !== null ? (
        <SettingsCard className="p-4">
          <FormStack className="max-w-none" data-testid="skill-detail-form">
            <FormField label={t('名称')} htmlFor="skill-edit-name">
              <Input
                id="skill-edit-name"
                className={FORM_CONTROL_CLS}
                value={fields.name}
                onChange={(event) => setFields((f) => f && { ...f, name: event.target.value })}
                placeholder="deploy-to-prod"
              />
              {validation.nameBad && (
                <FieldError>
                  {t('名称须以字母或数字开头，只能含字母、数字、点、横杠、下划线，最长 64 字符。')}
                </FieldError>
              )}
            </FormField>
            <FormField label={t('描述')} htmlFor="skill-edit-desc">
              <Input
                id="skill-edit-desc"
                className={FORM_CONTROL_CLS}
                value={fields.description}
                onChange={(event) =>
                  setFields((f) => f && { ...f, description: event.target.value })
                }
                placeholder={t('这个技能做什么、什么时候用它。')}
              />
              {validation.roundTripBad && (
                <FieldError>
                  {t('描述不要用引号整体包裹——保存时引号会被剥去，与表单值不一致。')}
                </FieldError>
              )}
            </FormField>
            <FormField label={t('SKILL.md 正文')} htmlFor="skill-edit-body">
              <Textarea
                id="skill-edit-body"
                className={`min-h-48 font-mono ${FORM_TEXTAREA_CLS}`}
                value={fields.body}
                onChange={(event) => setFields((f) => f && { ...f, body: event.target.value })}
              />
              <SkillBodyFieldErrors
                tooLarge={validation.tooLarge}
                error={error}
                limitKb={Math.round(MAX_SKILL_FILE_BYTES / 1000)}
              />
            </FormField>
          </FormStack>
        </SettingsCard>
      ) : (
        renderedBody
      )}
      <AlertDialogShell
        title={t('覆盖本地修改？')}
        ariaLabel={t('覆盖本地修改')}
        open={confirmOverwrite}
        busy={mutations.refreshSkill.isPending}
        onClose={() => {
          if (!mutations.refreshSkill.isPending) setConfirmOverwrite(false);
        }}
        footer={
          <AlertDialogActions
            cancelLabel={t('取消')}
            confirmLabel={mutations.refreshSkill.isPending ? t('更新中…') : t('覆盖并更新')}
            busy={mutations.refreshSkill.isPending}
            onCancel={() => {
              if (!mutations.refreshSkill.isPending) setConfirmOverwrite(false);
            }}
            onConfirm={() => updateFromSource(true)}
          />
        }
      >
        <p className="m-0 text-ui text-foreground">
          {source?.localChangesUnknown === true
            ? t('无法确认「{name}」导入后是否改过，更新会用来源的版本覆盖它。', {
                name: displayName,
              })
            : t('「{name}」导入后改过，更新会用来源的版本替换这些修改。', { name: displayName })}
        </p>
      </AlertDialogShell>
    </div>
  );
}
