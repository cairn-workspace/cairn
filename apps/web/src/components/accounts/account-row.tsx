import { type AccountVendor, accountNeedsSignIn, type MachineAccountEntry } from '@cairn/shared';
import { cn } from 'cn';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  type AccountHost,
  isCoordinatorHost,
  useAccountSwitchSettings,
} from '../../api/runner-accounts.js';
import { relativeTime } from '../../board/rel-time.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { HostLabel } from './account-parts.js';
import { accountStateWord, UsageWindows, useResetClock } from './account-usage.js';
import {
  type AccountPlace,
  accountIdentityNote,
  accountKnown,
  accountName,
  hostShortName,
  planBadgeLabel,
  VENDOR_MARKS,
} from './account-vendors.js';

const NEEDS_YOU_INK = 'text-(--accent-text)';

export const placeHostNames = (
  places: readonly AccountPlace[],
  hosts: readonly AccountHost[],
  t: TFunc,
) => [...new Set(places.map((place) => hostShortName(place.host, hosts)))].join(t('、'));

export function AccountTag({ children }: { children: ReactNode }) {
  return (
    <span
      data-testid="account-tag"
      className="flex-none text-caption whitespace-nowrap text-content-secondary"
    >
      {children}
    </span>
  );
}

export interface LineAction {
  label: string;
  testId: string;
  onClick: () => void;
}

export function LineLink({ action, dot = true }: { action: LineAction; dot?: boolean }) {
  return (
    <>
      {dot && <span aria-hidden>·</span>}
      <Button
        variant="link"
        size="sm"
        data-testid={action.testId}
        className="relative h-auto flex-none p-0 text-caption text-content-secondary underline underline-offset-3 hover:text-foreground"
        onClick={action.onClick}
      >
        {action.label}
      </Button>
    </>
  );
}

export function AccountPlaceLine({
  host,
  hosts,
  word,
  needsYou = false,
  lead,
  action,
}: {
  host: AccountHost;
  hosts: readonly AccountHost[];
  word: string;
  needsYou?: boolean;
  lead?: ReactNode;
  action?: LineAction;
}) {
  return (
    <span
      data-testid="account-place-line"
      data-host-id={host.id}
      className="flex min-w-0 items-center gap-1.5 text-caption text-content-secondary"
    >
      {lead}
      <HostLabel host={host} hosts={hosts} className="flex-none" />
      {word !== '' && <span className={cn('min-w-0', needsYou && NEEDS_YOU_INK)}>{word}</span>}
      {action !== undefined && <LineLink action={action} dot={word !== ''} />}
    </span>
  );
}

function AccountNameText({ account }: { account: MachineAccountEntry }) {
  const { t } = useI18n();
  const title = accountName(account, t);
  return (
    <span
      data-testid="account-name"
      title={title}
      className={cn(
        'min-w-0 truncate text-ui font-medium',
        accountKnown(account) ? 'text-foreground' : 'text-content-secondary',
      )}
    >
      {title}
    </span>
  );
}

function AccountPlanBadge({ account }: { account: MachineAccountEntry }) {
  const plan = planBadgeLabel(account.plan);
  return plan === '' ? null : (
    <Badge
      variant="outline"
      data-testid="account-plan"
      className="flex-none font-normal text-content-secondary"
    >
      {plan}
    </Badge>
  );
}

export function AccountTitle({
  vendor,
  account,
}: {
  vendor: AccountVendor;
  account: MachineAccountEntry;
}) {
  const { Mark } = VENDOR_MARKS[vendor];
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Mark width={16} height={16} className="flex-none" />
      <AccountNameText account={account} />
      <AccountPlanBadge account={account} />
    </span>
  );
}

export interface AccountPlaces {
  readonly places: readonly AccountPlace[];
  readonly hosts: readonly AccountHost[];
  readonly onRelogin: (place: AccountPlace) => void;
  readonly pending?: {
    readonly hostIds: ReadonlySet<string>;
    readonly lines: readonly ReactNode[];
  };
}

export function AccountLine({
  vendor,
  account,
  current,
  paused = account.paused === true,
  name,
  tags,
  aside,
  where,
  footer,
}: {
  vendor: AccountVendor;
  account: MachineAccountEntry;
  current: boolean | string;
  paused?: boolean | string;
  name?: ReactNode;
  tags?: ReactNode;
  aside?: ReactNode;
  where?: AccountPlaces;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const clock = useResetClock();
  const automatic = useAccountSwitchSettings().automatic === true;
  const now = Date.now();
  const stateWord = (entry: MachineAccountEntry) =>
    accountStateWord(entry, t, (ts) => clock(ts, now), now);
  const word = stateWord(account);
  const note = accountIdentityNote(account);
  const showUsage = !accountNeedsSignIn(account) && account.state !== 'unknown';
  const currentLabel = typeof current === 'string' ? current : t('当前使用');
  const working =
    where?.places.filter((place) => place.host.online && !accountNeedsSignIn(place.account)) ?? [];
  const lines = (where?.places ?? []).flatMap((place) => {
    if (where === undefined) return [];
    const key = `${place.host.id}:${place.account.id}`;
    if (where.pending?.hostIds.has(place.host.id) === true) return [];
    if (!place.host.online && !isCoordinatorHost(place.host)) {
      const seen = relativeTime(place.host.lastSeenAt, now, t);
      return [
        <AccountPlaceLine
          key={key}
          host={place.host}
          hosts={where.hosts}
          word={seen === '' ? t('离线') : t('离线 · {seen}', { seen })}
        />,
      ];
    }
    if (!accountNeedsSignIn(place.account)) return [];
    const placeWord = stateWord(place.account) ?? '';
    return [
      <AccountPlaceLine
        key={key}
        host={place.host}
        hosts={where.hosts}
        needsYou
        word={placeWord === word ? '' : placeWord}
        action={{
          label: t('重新登录'),
          testId: 'account-relogin',
          onClick: () => where.onRelogin(place),
        }}
      />,
    ];
  });
  return (
    <span
      data-testid="account-line"
      data-current={current === false ? undefined : 'true'}
      className="grid min-w-0 flex-1 grid-cols-[1rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1"
    >
      <span className="flex min-h-5 items-center justify-center self-stretch">
        {current !== false && (
          <Check
            data-testid="account-current"
            role="img"
            aria-label={currentLabel}
            className="size-4 text-foreground"
          />
        )}
      </span>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {name ?? <AccountNameText account={account} />}
          <AccountPlanBadge account={account} />
          {word !== null && (
            <span
              data-testid="account-state"
              className={cn(
                'flex-none text-caption whitespace-nowrap',
                account.state === 'unknown' ? 'text-content-secondary' : NEEDS_YOU_INK,
              )}
            >
              {word}
            </span>
          )}
          {automatic && paused !== false && (
            <AccountTag>{typeof paused === 'string' ? paused : t('已暂停')}</AccountTag>
          )}
          {tags}
        </span>
        {aside}
      </span>
      {(note !== '' || working.length > 0 || showUsage) && (
        <span className="col-start-2 flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <span
            data-testid="account-hosts"
            className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
          >
            {note !== '' && (
              <span
                data-testid="account-identity-note"
                className="min-w-0 truncate text-caption text-content-secondary"
                title={note}
              >
                {note}
              </span>
            )}
            {where !== undefined &&
              working.map((place) => (
                <HostLabel key={place.host.id} host={place.host} hosts={where.hosts} />
              ))}
          </span>
          {showUsage && (
            <span className="relative ml-auto flex max-w-full flex-none items-center">
              <UsageWindows vendor={vendor} account={account} />
            </span>
          )}
        </span>
      )}
      {lines.length + (where?.pending?.lines.length ?? 0) > 0 && (
        <span className="col-start-2 flex min-w-0 flex-col gap-1">
          {lines}
          {where?.pending?.lines}
        </span>
      )}
      {footer !== undefined && footer !== false && (
        <span className="col-start-2 flex min-w-0">{footer}</span>
      )}
    </span>
  );
}

export function AccountVendorLabel({
  vendor,
  caption,
}: {
  vendor: AccountVendor;
  caption?: string;
}) {
  const { Mark, name } = VENDOR_MARKS[vendor];
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Mark aria-hidden className="size-3.5 flex-none" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {caption !== undefined && <span className="font-normal">{caption}</span>}
    </span>
  );
}

export function AccountEmptyLine() {
  const { t } = useI18n();
  return (
    <span className="grid min-w-0 flex-1 grid-cols-[1rem_minmax(0,1fr)] items-center gap-x-2">
      <span />
      <span className="truncate text-ui text-content-secondary">{t('暂无已登录的账号')}</span>
    </span>
  );
}
