import {
  type GitReceipt,
  gitReceiptOfStreamPayload,
  type ProjectRecord,
  type StreamRecord,
  type TaskShip,
  type TaskShipConflictReason,
} from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, CircleAlert, GitBranch, GitMerge, GitPullRequest } from 'lucide-react';
import { type ComponentType, type SVGProps, useState } from 'react';
import { COMPOSER_NOTICE_ACTION_CLS } from '../components/chat/composer-notice.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { shipOarSession, taskShipConflictOf } from '../oar/api.js';

/**
 * 「合并」 on a finished task (s133, Amp's Ship: the main button of the thread's changes; Paseo's git action keeps a
 * label, a pending label and the reason it is unavailable). The task's changes are its latest git receipt; the server's
 * `ship` on the task says how merging them went.
 */
export type TaskShipView =
  | { state: 'ready'; receipt: GitReceipt; target: string | null; custom: boolean }
  | { state: 'shipping'; receipt: GitReceipt | null; target: string | null; custom: boolean }
  | { state: 'shipped'; target: string | null; headSha: string | null }
  | { state: 'pull-request'; prUrl: string; reason: string | null }
  | { state: 'failed'; target: string | null; reason: string | null };

type ShipProject = Pick<ProjectRecord, 'repoKind' | 'baseBranch' | 'shipInstruction'>;

function latestReceipt(
  records: readonly Pick<StreamRecord, 'kind' | 'payload' | 'at'>[],
): { receipt: GitReceipt; at: number } | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind !== 'tool') continue;
    const receipt = gitReceiptOfStreamPayload(record.payload);
    if (receipt !== null) return { receipt, at: record.at };
  }
  return null;
}

// What POST /ship accepts (apps/server task-ship.ts, its no-git-workspace and nothing-to-ship checks): the button is
// offered exactly when the server would take it.
function serverWouldShip(receipt: GitReceipt, ship: TaskShip | null | undefined): boolean {
  return (
    receipt.headSha !== null &&
    receipt.reason !== 'no_changes' &&
    receipt.reason !== 'repo_missing' &&
    !(receipt.ahead === 0 && receipt.ship === undefined) &&
    !(ship?.state === 'shipped' && ship.headSha === receipt.headSha && ship.prUrl === undefined)
  );
}

function shipViewOf(ship: TaskShip): TaskShipView {
  if (ship.state === 'failed')
    return { state: 'failed', target: ship.target ?? null, reason: ship.reason ?? null };
  if (ship.prUrl !== undefined)
    return { state: 'pull-request', prUrl: ship.prUrl, reason: ship.reason ?? null };
  return { state: 'shipped', target: ship.target ?? null, headSha: ship.headSha ?? null };
}

export function taskShipView(input: {
  ship: TaskShip | null | undefined;
  project: ShipProject | undefined;
  records: readonly Pick<StreamRecord, 'kind' | 'payload' | 'at'>[];
}): TaskShipView | null {
  const { project, ship } = input;
  if (project?.repoKind !== 'github' && project?.repoKind !== 'local') return null;
  const custom = (project.shipInstruction ?? '').trim() !== '';
  const latest = latestReceipt(input.records);
  if (ship?.state === 'shipping')
    return {
      state: 'shipping',
      receipt: latest?.receipt ?? null,
      target: ship.target ?? null,
      custom,
    };
  // A later turn's receipt (one that is not the ship turn's own) with new commits is new work to merge.
  const fresh =
    latest !== null &&
    latest.receipt.ship === undefined &&
    (ship == null || latest.at > ship.at) &&
    serverWouldShip(latest.receipt, ship);
  if (fresh)
    return { state: 'ready', receipt: latest.receipt, target: project.baseBranch ?? null, custom };
  return ship == null ? null : shipViewOf(ship);
}

export const SHIP_CONFLICT_WORDS: Record<TaskShipConflictReason, string> = {
  'not-a-project-task': '这个任务不属于带仓库的项目，无法合并',
  'no-git-workspace': '这个任务的 Git 工作区已不存在，无法合并',
  'nothing-to-ship': '暂无需要合并的改动',
  'already-shipping': '这个任务已在合并中',
  'session-running': '任务运行结束后才能合并',
};

export const FINAL_SHIP_CONFLICTS = new Set<TaskShipConflictReason>([
  'not-a-project-task',
  'no-git-workspace',
  'nothing-to-ship',
]);

export function ShipStateIcon({
  state,
  className,
}: {
  state: TaskShipView['state'];
  className?: string;
}) {
  const Icon = ICONS[state];
  return (
    <Icon
      aria-hidden="true"
      className={cn(
        'size-4 flex-none',
        state === 'failed' ? 'text-destructive' : 'text-content-secondary',
        className,
      )}
    />
  );
}

export function shipDestinationLabel(target: string | null, custom: boolean, t: TFunc): string {
  return custom ? t('按项目的合并方式') : t('合并到 {target}', { target: target ?? t('默认分支') });
}

const ICONS: Record<TaskShipView['state'], ComponentType<SVGProps<SVGSVGElement>>> = {
  ready: GitBranch,
  shipping: GitBranch,
  shipped: GitMerge,
  'pull-request': GitPullRequest,
  failed: CircleAlert,
};

const REASON_CLAMP_CHARS = 120;

export function pullRequestNumber(url: string): string | null {
  return /\/(?:pull|pulls|merge_requests)\/(\d+)/.exec(url)?.[1] ?? null;
}

function ReceiptFiles({ receipt }: { receipt: GitReceipt }) {
  const { t } = useI18n();
  return (
    <ul
      data-testid="task-ship-file-list"
      className="m-0 mt-1 flex list-none flex-col gap-0.5 py-1 pl-6 text-caption text-content-secondary"
    >
      {receipt.files.map((file) => (
        <li key={file} data-testid="task-ship-file" title={file} className="truncate font-mono">
          {truncateMiddle(file, 72)}
        </li>
      ))}
      {receipt.omittedFiles !== undefined && (
        <li>{t('另有 {n} 个文件', { n: receipt.omittedFiles })}</li>
      )}
    </ul>
  );
}

export function ShipReason({ text }: { text: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const long = Array.from(text).length > REASON_CLAMP_CHARS;
  return (
    <div className="flex min-w-0 items-start gap-1 pl-6">
      <p
        data-testid="task-ship-reason"
        title={long && !open ? text : undefined}
        className={cn(
          'm-0 min-w-0 flex-1 text-pretty whitespace-pre-line text-content-secondary [overflow-wrap:anywhere]',
          long && !open && 'line-clamp-3',
        )}
      >
        {text}
      </p>
      {long && (
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={open}
          className="flex-none text-content-secondary pointer-coarse:h-11"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? t('收起') : t('展开')}
        </Button>
      )}
    </div>
  );
}

export interface TaskShipBarProps {
  sessionId: string;
  view: TaskShipView;
  /** The task is running a turn: 「合并」 waits for it to end. */
  running: boolean;
  /** The `ship` the bar last saw; a press is pending until the server's answer changes it. */
  shipAt: number | null;
}

/** The task's changes above its composer, with 「合并」 or how merging them went. */
export function TaskShipBar({ sessionId, view, running, shipAt }: TaskShipBarProps) {
  const { t } = useI18n();
  const [filesOpen, setFilesOpen] = useState(false);
  const [pressed, setPressed] = useState<{ shipAt: number | null } | null>(null);
  // A refusal speaks for the moment it answered: a new ship state, run or end of a run clears it.
  const moment = `${shipAt ?? ''}:${running}:${view.state}`;
  const [refusal, setRefusal] = useState<{ reason: TaskShipConflictReason; moment: string } | null>(
    null,
  );
  const refused = refusal !== null && refusal.moment === moment ? refusal.reason : null;
  // A press waits for the server's `ship` to move on from the one it was made against.
  const pending = pressed !== null && pressed.shipAt === shipAt && view.state !== 'shipping';
  const receipt = view.state === 'ready' || view.state === 'shipping' ? view.receipt : null;
  const fileCount = receipt === null ? 0 : receipt.files.length + (receipt.omittedFiles ?? 0);
  const target = 'target' in view ? view.target : null;
  const destination = shipDestinationLabel(
    target,
    (view.state === 'ready' || view.state === 'shipping') && view.custom,
    t,
  );

  const press = () => {
    if (running || pending || view.state === 'shipping') return;
    setRefusal(null);
    setPressed({ shipAt });
    shipOarSession(sessionId).then(
      () => undefined,
      (error: unknown) => {
        setPressed(null);
        const reason = taskShipConflictOf(error);
        if (reason !== null) setRefusal({ reason, moment });
        else toastError(t('未能开始合并，请重试。'), error);
      },
    );
  };

  const summary = (() => {
    if (refused !== null && view.state !== 'shipping') return t(SHIP_CONFLICT_WORDS[refused]);
    switch (view.state) {
      case 'ready':
      case 'shipping':
        return (
          <>
            {receipt !== null && fileCount > 0 ? (
              <Button
                variant="ghost"
                size="xs"
                data-testid="task-ship-files"
                aria-expanded={filesOpen}
                className="-ml-1 h-6 gap-0.5 pr-0.5 pl-1 text-ui font-normal text-content-secondary pointer-coarse:h-11"
                onClick={() => setFilesOpen((open) => !open)}
              >
                {t('{n} 个文件', { n: fileCount })}
                <ChevronDown
                  aria-hidden="true"
                  className={cn('size-3.5', filesOpen && 'rotate-180')}
                />
              </Button>
            ) : (
              receipt !== null && <span>{t('{n} 个提交', { n: receipt.ahead })}</span>
            )}
            {receipt !== null && ' · '}
            <span title={target ?? undefined}>{destination}</span>
          </>
        );
      case 'shipped':
        return (
          <>
            {target === null ? t('已合并') : t('已合并到 {target}', { target })}
            {view.headSha !== null && (
              <>
                {' · '}
                <span className="font-mono" title={view.headSha}>
                  {view.headSha.slice(0, 7)}
                </span>
              </>
            )}
          </>
        );
      case 'pull-request':
        return (
          <>
            {t('已创建')}{' '}
            <a
              href={view.prUrl}
              target="_blank"
              rel="noreferrer"
              className="text-(--chat-link) hover:underline"
            >
              {pullRequestNumber(view.prUrl) === null
                ? t('PR 链接')
                : t('PR #{n}', { n: pullRequestNumber(view.prUrl) ?? '' })}
            </a>
          </>
        );
      case 'failed':
        return target === null ? t('未能合并') : t('未能合并到 {target}', { target });
    }
  })();

  const showButton =
    (view.state === 'ready' || view.state === 'shipping' || view.state === 'failed') &&
    !(refused !== null && FINAL_SHIP_CONFLICTS.has(refused));
  const busy = pending || view.state === 'shipping';
  const waiting = running && !busy;
  const buttonLabel = busy ? t('正在合并') : view.state === 'failed' ? t('重试') : t('合并');
  const button = showButton && (
    <Button
      variant="primary"
      size="sm"
      data-testid="task-ship-button"
      aria-disabled={busy || waiting || undefined}
      aria-busy={busy || undefined}
      className={cn(
        COMPOSER_NOTICE_ACTION_CLS,
        (busy || waiting) &&
          'cursor-default bg-secondary/50 text-content-faint hover:bg-secondary/50 active:bg-secondary/50',
      )}
      onClick={press}
    >
      {busy && <RingSpinner data-icon="inline-start" />}
      {buttonLabel}
    </Button>
  );
  return (
    <div
      data-testid="task-ship"
      data-state={view.state}
      role="status"
      className="flex min-w-0 flex-col text-left text-ui text-content-secondary tabular-nums"
    >
      <div className="flex min-h-8 min-w-0 items-center gap-2">
        <ShipStateIcon state={view.state} />
        <span
          data-testid="task-ship-summary"
          className={cn(
            'min-w-0 flex-1 truncate',
            (view.state === 'shipped' ||
              view.state === 'pull-request' ||
              view.state === 'failed') &&
              'text-foreground',
          )}
        >
          {summary}
        </span>
        {button !== false &&
          (waiting ? (
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex flex-none" />}>
                {button}
              </TooltipTrigger>
              <TooltipContent>{t('任务运行结束后才能合并')}</TooltipContent>
            </Tooltip>
          ) : (
            button
          ))}
      </div>
      {filesOpen && receipt !== null && refused === null && <ReceiptFiles receipt={receipt} />}
      {(view.state === 'failed' || view.state === 'pull-request') && view.reason !== null && (
        <ShipReason text={view.reason} />
      )}
    </div>
  );
}
