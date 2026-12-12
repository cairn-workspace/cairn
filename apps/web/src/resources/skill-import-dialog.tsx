import { ChevronDown } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ApiError } from '../api/client.js';
import {
  useApiMutations,
  useCapabilities,
  useGithubConnection,
  useGithubRepos,
  useSkillGithubCandidates,
} from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { FilterPicker } from '../components/filter-picker.js';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { SegmentedTabs } from '../components/segmented.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Empty } from '../components/ui/empty.js';
import { FieldError } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { SearchField, SearchInput } from '../components/ui/search-field.js';
import { toastError } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { GithubConnectionDeviceDialog } from '../pages/github-connection-device-dialog.js';

type Tab = 'github' | 'source' | 'computers';

export interface ComputerSkillCandidate {
  name: string;
  description: string;
  computerName?: string;
}

interface CandidateItem {
  id: string;
  description: string | null;
  sourcePath: string;
  alreadyImported: boolean;
  problem: 'missing-name' | 'invalid-name' | 'missing-description' | null;
  subtitle?: string | null;
}

interface ErrorCopy {
  headline: string;
  detail: string;
}

const PROBLEM_COPY: Record<NonNullable<CandidateItem['problem']>, string> = {
  'missing-name': 'SKILL.md 缺少名称',
  'invalid-name': '名称不能用作目录名',
  'missing-description': 'SKILL.md 缺少描述',
};

function serverErrorCopy(err: unknown, t: (s: string) => string): ErrorCopy {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      return { headline: t('同名技能已存在——先处理现有技能，再重新导入。'), detail: err.message };
    }
    if (err.status === 400) {
      return { headline: t('来源未通过校验。'), detail: err.message };
    }
    if (err.status === 502 || err.status === 504) {
      return { headline: t('拉取来源失败——稍后重试。'), detail: err.message };
    }
    return { headline: t('导入失败，请重试。'), detail: err.message };
  }
  return { headline: t('导入失败，请重试。'), detail: '' };
}

function ErrorLine({ error }: { error: ErrorCopy }) {
  return (
    <FieldError title={error.detail !== '' ? error.detail : undefined}>{error.headline}</FieldError>
  );
}

function importable(c: CandidateItem): boolean {
  return !c.alreadyImported && c.problem === null;
}

function addableCandidates(candidates: CandidateItem[], selected: Set<string>): CandidateItem[] {
  const taken = new Set(candidates.filter((c) => selected.has(c.sourcePath)).map((c) => c.id));
  const out: CandidateItem[] = [];
  for (const c of candidates) {
    if (!importable(c) || selected.has(c.sourcePath) || taken.has(c.id)) continue;
    taken.add(c.id);
    out.push(c);
  }
  return out;
}

function CandidateList({
  candidates,
  selected,
  failed,
  onToggle,
  onSelectAll,
}: {
  candidates: CandidateItem[];
  selected: Set<string>;
  failed: Map<string, ErrorCopy>;
  onToggle: (c: CandidateItem) => void;
  onSelectAll: (all: boolean) => void;
}) {
  const { t } = useI18n();
  const selectedIds = new Set(
    candidates.filter((c) => selected.has(c.sourcePath)).map((c) => c.id),
  );
  const shownSelected = candidates.some((c) => selected.has(c.sourcePath));
  const addable = addableCandidates(candidates, selected);
  // Select-all sits above the list; the list is one group box (the group tint, no stroke and no lines between rows,
  // V4 and V28), its rows told apart by space.
  return (
    <div data-testid="skill-candidates" className="flex flex-col gap-1">
      <label
        htmlFor="skill-candidate-all"
        className="flex cursor-pointer items-center gap-3 px-3 py-2 text-ui text-foreground has-disabled:cursor-default"
      >
        <Checkbox
          id="skill-candidate-all"
          data-testid="skill-candidate-all"
          checked={shownSelected && addable.length === 0}
          indeterminate={shownSelected && addable.length > 0}
          disabled={!shownSelected && addable.length === 0}
          onCheckedChange={() => onSelectAll(addable.length > 0)}
          aria-label={t('全选')}
        />
        {t('全选')}
      </label>
      <div className="flex max-h-80 flex-col gap-0.5 overflow-y-auto rounded-(--radius-card) bg-group p-1">
        {candidates.map((c, index) => {
          const checkboxId = `skill-candidate-${index}`;
          const checked = selected.has(c.sourcePath);
          const reason = c.alreadyImported
            ? t('已导入')
            : c.problem !== null
              ? t(PROBLEM_COPY[c.problem])
              : !checked && selectedIds.has(c.id)
                ? t('已勾选另一个同名技能')
                : null;
          const error = failed.get(c.sourcePath);
          return (
            <label
              key={c.sourcePath}
              htmlFor={checkboxId}
              data-testid="skill-candidate"
              data-skill-id={c.id}
              className="flex cursor-pointer items-start gap-3 rounded-(--radius-control) px-2 py-2 has-disabled:cursor-default"
            >
              <Checkbox
                id={checkboxId}
                className="mt-0.5"
                checked={checked}
                disabled={reason !== null}
                onCheckedChange={() => onToggle(c)}
                aria-label={c.id}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-baseline gap-2">
                  <span className="truncate text-ui text-foreground">{c.id}</span>
                  {c.subtitle != null && c.subtitle !== '' && (
                    <span className="truncate font-mono text-caption text-content-secondary">
                      {c.subtitle}
                    </span>
                  )}
                  {reason !== null && (
                    <span className="shrink-0 text-ui text-content-secondary">{reason}</span>
                  )}
                </span>
                {c.description !== null && (
                  <span className="line-clamp-2 text-ui text-content-secondary">
                    {c.description}
                  </span>
                )}
                {error !== undefined && <ErrorLine error={error} />}
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

export function SkillImportDialog({
  open,
  onClose,
  computerSkills = [],
}: {
  open: boolean;
  onClose: () => void;
  computerSkills?: ComputerSkillCandidate[];
}) {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [tab, setTab] = useState<Tab>('source');
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<ErrorCopy | null>(null);
  const [githubQuery, setGithubQuery] = useState('');
  const [computersQuery, setComputersQuery] = useState('');
  const [githubRepo, setGithubRepo] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const [fixtureAuth, setFixtureAuth] = useState<boolean | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Map<string, ErrorCopy>>(new Map());
  const [importing, setImporting] = useState(false);
  const githubSelected = open && tab === 'github';
  const connectionQ = useGithubConnection(teamId, live && githubSelected);
  const capabilitiesQ = useCapabilities(live && githubSelected);
  const connectionPending =
    live && githubSelected && (connectionQ.isPending || capabilitiesQ.isPending);
  const connected = live
    ? (connectionQ.data?.connected ?? false)
    : (fixtureAuth ?? fixture.github?.connected === true);
  const deviceInstallUrl = capabilitiesQ.data?.githubDeviceInstallUrl ?? null;
  const signInOff =
    live &&
    !connectionPending &&
    !connected &&
    deviceInstallUrl === null &&
    capabilitiesQ.data?.githubOAuth !== true;
  const login = live ? connectionQ.data?.login : fixture.github?.login;
  const reposQ = useGithubRepos(live && githubSelected && connected);
  const repos = live ? (reposQ.data?.repos ?? []) : (fixture.github?.repos ?? []);
  const grantReposUrl = live
    ? (reposQ.data?.grantReposUrl ?? null)
    : (fixture.github?.grantReposUrl ?? null);
  const githubCandidatesQ = useSkillGithubCandidates(
    teamId,
    githubRepo,
    live && githubSelected && connected && githubRepo !== '',
  );

  useEffect(() => {
    if (!open) {
      setSource(null);
      setError(null);
      setGithubQuery('');
      setComputersQuery('');
      setGithubRepo('');
      setPickerOpen(false);
      setDeviceOpen(false);
      setFixtureAuth(null);
      setSelected(new Set());
      setFailed(new Map());
      setTab('source');
      return;
    }
    setSource('');
  }, [open]);

  const switchTab = (next: Tab) => {
    if (busy) return;
    setTab(next);
    setSelected(new Set());
    setFailed(new Map());
    setError(null);
  };

  const githubCandidates: CandidateItem[] = (githubCandidatesQ.data?.candidates ?? []).map((c) => ({
    id: c.id,
    description: c.description,
    sourcePath: c.url,
    subtitle: c.path === '' ? null : c.path,
    alreadyImported: c.alreadyImported,
    problem: c.problem,
  }));
  const githubNeedle = githubQuery.trim().toLowerCase();
  const shownGithub =
    githubNeedle === ''
      ? githubCandidates
      : githubCandidates.filter(
          (c) =>
            c.id.toLowerCase().includes(githubNeedle) ||
            (c.subtitle ?? '').toLowerCase().includes(githubNeedle) ||
            (c.description ?? '').toLowerCase().includes(githubNeedle),
        );

  const computerCandidates: CandidateItem[] = computerSkills.map((skill) => ({
    id: skill.name,
    description: skill.description === '' ? null : skill.description,
    sourcePath: skill.name,
    subtitle: skill.computerName ?? null,
    alreadyImported: false,
    problem: null,
  }));
  const computerNeedle = computersQuery.trim().toLowerCase();
  const shownComputers =
    computerNeedle === ''
      ? computerCandidates
      : computerCandidates.filter(
          (c) =>
            c.id.toLowerCase().includes(computerNeedle) ||
            (c.subtitle ?? '').toLowerCase().includes(computerNeedle) ||
            (c.description ?? '').toLowerCase().includes(computerNeedle),
        );

  const trimmedSource = source?.trim() ?? '';
  const sourceFilled = trimmedSource !== '';
  const busy = importing || mutations.importSkill.isPending;
  const submittable = !busy && (tab === 'source' ? sourceFilled : selected.size > 0);

  const close = () => {
    if (!busy) onClose();
  };

  const toggle = (c: CandidateItem) => {
    if (busy) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(c.sourcePath)) next.delete(c.sourcePath);
      else next.add(c.sourcePath);
      return next;
    });
  };

  const selectAll = (all: boolean) => {
    if (busy) return;
    const visible = tab === 'computers' ? shownComputers : shownGithub;
    setSelected((prev) => {
      const next = new Set(prev);
      if (all) for (const c of addableCandidates(visible, prev)) next.add(c.sourcePath);
      else for (const c of visible) next.delete(c.sourcePath);
      return next;
    });
  };

  const importPicked = async (kind: 'url' | 'computerSkillId') => {
    setImporting(true);
    const errors = new Map<string, ErrorCopy>();
    for (const ref of selected) {
      try {
        await mutations.importSkill.mutateAsync(
          kind === 'url' ? { url: ref } : { computerSkillId: ref },
        );
      } catch (err) {
        errors.set(ref, serverErrorCopy(err, t));
      }
    }
    setImporting(false);
    if (errors.size === 0) {
      onClose();
      return;
    }
    setFailed(errors);
    setSelected(new Set(errors.keys()));
  };

  const startGithubAuth = () => {
    if (live && deviceInstallUrl !== null) {
      setDeviceOpen(true);
    } else if (live) {
      mutations.startGithubOAuth.mutate(undefined, {
        onSuccess: (data) => window.location.assign(data.authorizationUrl),
        onError: (err) => toastError(t('暂时无法连接 GitHub，请稍后重试。'), err),
      });
    } else if (!blockDemoWrite()) {
      setFixtureAuth(true);
    }
  };

  const disconnectGithub = () => {
    setPickerOpen(false);
    setGithubRepo('');
    setSelected(new Set());
    setFailed(new Map());
    if (live) {
      mutations.disconnectGithub.mutate(undefined, {
        onError: (err) => toastError(t('断开连接失败，请重试。'), err),
      });
    } else if (!blockDemoWrite()) {
      setFixtureAuth(false);
    }
  };

  const submit = () => {
    if (!submittable) return;
    if (!live) {
      blockDemoWrite();
      onClose();
      return;
    }
    setError(null);
    if (tab === 'github') {
      void importPicked('url');
      return;
    }
    if (tab === 'computers') {
      void importPicked('computerSkillId');
      return;
    }
    if (!sourceFilled) return;
    const body = /^https?:\/\//i.test(trimmedSource)
      ? { url: trimmedSource }
      : { localPath: trimmedSource };
    mutations.importSkill.mutate(body, {
      onSuccess: onClose,
      onError: (err) => setError(serverErrorCopy(err, t)),
    });
  };

  const primaryLabel = busy
    ? t('导入中…')
    : (tab === 'github' || tab === 'computers') && selected.size > 0
      ? t('导入 {count} 个', { count: selected.size })
      : t('导入');

  return (
    <>
      <DialogShell
        title={t('导入技能')}
        open={open}
        busy={busy}
        onClose={close}
        size="m"
        footer={
          <FormActions
            className="pt-0"
            primary={{ label: primaryLabel, onClick: submit, disabled: !submittable }}
            secondary={{ label: t('取消'), onClick: close, disabled: busy }}
          />
        }
      >
        {source === null ? null : (
          <FormStack className="max-w-none">
            <SegmentedTabs
              slide
              value={tab}
              onChange={switchTab}
              options={[
                { value: 'source', label: t('路径或链接'), testId: 'skill-import-tab-source' },
                { value: 'github', label: t('从 GitHub 选择'), testId: 'skill-import-tab-github' },
                { value: 'computers', label: t('执行机'), testId: 'skill-import-tab-computers' },
              ]}
            />
            {tab === 'computers' ? (
              <>
                {computerCandidates.length > 0 && (
                  <SearchField>
                    <SearchInput
                      aria-label={t('搜索技能')}
                      value={computersQuery}
                      onChange={(event) => setComputersQuery(event.target.value)}
                      placeholder={t('搜索技能')}
                    />
                  </SearchField>
                )}
                {shownComputers.length === 0 ? (
                  <Empty
                    data-testid="skill-candidates-empty"
                    className="flex-none items-start justify-start p-0 text-left text-ui text-content-secondary"
                  >
                    {computerCandidates.length === 0
                      ? t('执行机上没有可导入的技能。')
                      : t('没有匹配的技能。')}
                  </Empty>
                ) : (
                  <CandidateList
                    candidates={shownComputers}
                    selected={selected}
                    failed={failed}
                    onToggle={toggle}
                    onSelectAll={selectAll}
                  />
                )}
              </>
            ) : tab === 'github' ? (
              connectionPending ? (
                <p className="text-ui text-content-secondary">{t('正在检查 GitHub 连接…')}</p>
              ) : !connected ? (
                <div className="flex flex-col gap-2">
                  {!signInOff ? (
                    <Button
                      variant="secondary"
                      data-testid="skill-github-connect"
                      className={`${FORM_CONTROL_CLS} w-full`}
                      onClick={startGithubAuth}
                    >
                      {t('认证 GitHub')}
                    </Button>
                  ) : null}
                  {signInOff && (
                    <p className="text-ui text-content-secondary">
                      {t('当前实例未配置 GitHub 授权，可切到「路径或链接」粘贴公开仓库地址。')}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <FilterPicker
                    open={pickerOpen}
                    onOpenChange={setPickerOpen}
                    alwaysFilter
                    loading={live && (reposQ.isPending || reposQ.isError)}
                    options={repos.map((repo) => ({
                      value: repo.full_name,
                      label: repo.full_name,
                    }))}
                    value={githubRepo === '' ? null : githubRepo}
                    onPick={(fullName) => {
                      setGithubRepo(fullName);
                      setGithubQuery('');
                      setComputersQuery('');
                      setSelected(new Set());
                      setFailed(new Map());
                      setError(null);
                      setPickerOpen(false);
                    }}
                    label={t('GitHub 仓库')}
                    placeholder={t('搜索仓库')}
                    filterLabel={t('搜索仓库')}
                    noun={t('仓库')}
                    countLabel={(count) => t('{count} 个仓库', { count })}
                    emptyText={t('没有匹配的仓库')}
                    popupTestId="github-picker"
                    trigger={
                      <Button
                        variant="secondary"
                        data-testid="skill-github-repo-picker"
                        className={`${FORM_CONTROL_CLS} w-full justify-between px-2.5 font-normal`}
                      />
                    }
                    triggerContent={
                      <>
                        {githubRepo === '' ? (
                          <span className="text-content-secondary">{t('选择 GitHub 仓库')}</span>
                        ) : (
                          <span className="truncate">{githubRepo}</span>
                        )}
                        <ChevronDown className="size-4 flex-none" />
                      </>
                    }
                    header={
                      <>
                        <span>
                          {login === undefined || login === ''
                            ? t('已连接')
                            : `${t('已连接')} · ${login}`}
                        </span>
                        <Button
                          variant="link"
                          className="h-auto p-0 text-caption"
                          onClick={disconnectGithub}
                        >
                          {t('断开连接')}
                        </Button>
                      </>
                    }
                    footer={
                      (live && reposQ.isError) || grantReposUrl !== null ? (
                        <>
                          {live && reposQ.isError && (
                            <div className="text-ui text-destructive" role="alert">
                              {t('暂时无法加载 GitHub 仓库列表，请稍后重试。')}
                            </div>
                          )}
                          {grantReposUrl !== null && (
                            <div>
                              {t('只显示已授权给 Cairn 的仓库')}
                              {' · '}
                              <a
                                href={grantReposUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-foreground underline underline-offset-2"
                              >
                                {t('去 GitHub 授权更多仓库')}
                              </a>
                            </div>
                          )}
                        </>
                      ) : undefined
                    }
                  />
                  {githubRepo !== '' && (
                    <>
                      {githubCandidates.length > 0 && (
                        <SearchField>
                          <SearchInput
                            aria-label={t('搜索技能')}
                            value={githubQuery}
                            onChange={(event) => setGithubQuery(event.target.value)}
                            placeholder={t('搜索技能')}
                          />
                        </SearchField>
                      )}
                      {githubCandidatesQ.isError ? (
                        <ErrorLine error={serverErrorCopy(githubCandidatesQ.error, t)} />
                      ) : githubCandidatesQ.isPending && live ? (
                        <p
                          data-testid="skill-github-loading"
                          className="text-ui text-content-secondary"
                        >
                          {t('正在扫描仓库里的技能…')}
                        </p>
                      ) : shownGithub.length === 0 ? (
                        <Empty
                          data-testid="skill-candidates-empty"
                          className="flex-none items-start justify-start p-0 text-left text-ui text-content-secondary"
                        >
                          {githubCandidates.length === 0
                            ? t('这个仓库里没有找到 SKILL.md。')
                            : t('没有匹配的技能。')}
                        </Empty>
                      ) : (
                        <>
                          <CandidateList
                            candidates={shownGithub}
                            selected={selected}
                            failed={failed}
                            onToggle={toggle}
                            onSelectAll={selectAll}
                          />
                          {githubCandidatesQ.data?.truncated === true && (
                            <p className="text-ui text-content-secondary">
                              {t('仅显示前 50 个技能，其余可切到「路径或链接」指定子目录导入。')}
                            </p>
                          )}
                        </>
                      )}
                    </>
                  )}
                </>
              )
            ) : (
              <>
                <FormField
                  label={t('本地路径或 GitHub 地址')}
                  htmlFor="dlg-skill-import-source"
                  help={t(
                    '填入服务器本机目录路径（需包含 SKILL.md），或以 https:// 开头的 GitHub 公共仓库地址；导入后可刷新。',
                  )}
                >
                  <Input
                    id="dlg-skill-import-source"
                    data-testid="skill-import-source"
                    className={FORM_CONTROL_CLS}
                    spellCheck={false}
                    disabled={busy}
                    value={source}
                    onChange={(event) => setSource(event.target.value)}
                    placeholder={t(
                      '例如 /Users/you/skills/deploy-to-prod 或 https://github.com/owner/repo',
                    )}
                  />
                </FormField>
                {error !== null && <ErrorLine error={error} />}
              </>
            )}
          </FormStack>
        )}
      </DialogShell>
      {deviceOpen && deviceInstallUrl !== null && (
        <GithubConnectionDeviceDialog
          teamId={teamId}
          installUrl={deviceInstallUrl}
          onClose={() => setDeviceOpen(false)}
          onConnected={() => {
            setDeviceOpen(false);
            void connectionQ.refetch();
            void reposQ.refetch();
          }}
        />
      )}
    </>
  );
}
