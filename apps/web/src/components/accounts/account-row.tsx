import {
  type AccountVendor,
  accountNeedsSignIn,
  accountVendorSignsInOncePerRunner,
  type MachineAccountEntry,
  type MachineDetectedLogin,
} from '@cairn/shared';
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
import { openExternalUrl } from '../../lib/open-external.js';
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
  hostSignsIn,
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

function AccountNameText({
  vendor,
  account,
}: {
  vendor: AccountVendor;
  account: MachineAccountEntry;
}) {
  const { t } = useI18n();
  const title = accountName(vendor, account, t);
  return (
    <span
      data-testid="account-name"
      title={title}
      className={cn(
        'min-w-0 text-ui font-medium [overflow-wrap:anywhere]',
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
      <AccountNameText vendor={vendor} account={account} />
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

export function AccountCurrentCheck({ on }: { on: boolean }) {
  const { t } = useI18n();
  return (
    <span className="flex h-5 w-4 flex-none items-center justify-center">
      {on && (
        <Check
          data-testid="account-current"
          role="img"
          aria-label={t('当前使用')}
          className="size-4 text-foreground"
        />
      )}
    </span>
  );
}

function accountNoteBesideName(vendor: AccountVendor, account: MachineAccountEntry, t: TFunc) {
  const note = accountIdentityNote(account);
  return note.toLowerCase() === accountName(vendor, account, t).trim().toLowerCase() ? '' : note;
}

const accountWorks = (account: MachineAccountEntry) =>
  !accountNeedsSignIn(account) && account.state !== 'suspended';

export function AccountLine({
  vendor,
  account,
  current = false,
  paused = account.paused === true,
  name,
  tags,
  aside,
  where,
  footer,
}: {
  vendor: AccountVendor;
  account: MachineAccountEntry;
  current?: boolean | string;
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
  const inSettings = where !== undefined;
  const stateWord = (entry: MachineAccountEntry) =>
    accountStateWord(entry, vendor, t, (ts) => clock(ts, now), now, inSettings ? 'long' : 'short');
  const word = stateWord(account);
  const tagWord = inSettings && account.state === 'limited' ? word : null;
  const pausedWord =
    automatic && paused !== false ? (typeof paused === 'string' ? paused : t('已暂停')) : null;
  const sideWord =
    word !== null && tagWord === null && (!inSettings || account.state === 'unknown')
      ? word
      : inSettings
        ? null
        : pausedWord;
  const showUsage =
    accountWorks(account) && account.state !== 'unknown' && (inSettings || word === null);
  const currentLabel =
    current === false ? null : typeof current === 'string' ? current : t('当前使用');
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
    if (place.account.state === 'suspended') {
      const appealUrl = place.account.appealUrl;
      return [
        <AccountPlaceLine
          key={key}
          host={place.host}
          hosts={where.hosts}
          needsYou
          word={stateWord(place.account) ?? ''}
          {...(appealUrl !== undefined
            ? {
                action: {
                  label: t('申诉'),
                  testId: 'account-appeal',
                  onClick: () => openExternalUrl(appealUrl, vendor),
                },
              }
            : {})}
        />,
      ];
    }
    if (!accountNeedsSignIn(place.account)) return [];
    const placeWord = stateWord(place.account) ?? '';
    if (!hostSignsIn(place.host, vendor)) {
      return [
        <AccountPlaceLine
          key={key}
          host={place.host}
          hosts={where.hosts}
          needsYou
          word={`${placeWord} · ${t('在这台执行机上重新登录 {vendor} 后自动恢复', { vendor: VENDOR_MARKS[vendor].name })}`}
        />,
      ];
    }
    return [
      <AccountPlaceLine
        key={key}
        host={place.host}
        hosts={where.hosts}
        needsYou
        word={placeWord}
        action={{
          label: t('重新登录'),
          testId: 'account-relogin',
          onClick: () => where.onRelogin(place),
        }}
      />,
    ];
  });
  const note = accountNoteBesideName(vendor, account, t);
  const working = where?.places.filter((place) => place.host.online && accountWorks(place.account));
  const showDetail = note !== '' || (working?.length ?? 0) > 0;
  return (
    <span
      data-testid="account-line"
      data-current={current === false ? undefined : 'true'}
      className="flex min-w-0 flex-1 flex-col gap-1"
    >
      <span className="flex min-w-0 items-start gap-x-2">
        <span className="flex min-h-5 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          {name ?? <AccountNameText vendor={vendor} account={account} />}
          <AccountPlanBadge account={account} />
          {currentLabel !== null && (
            <span
              data-testid="account-current"
              className="flex-none text-caption font-medium whitespace-nowrap text-running-text"
            >
              {currentLabel}
            </span>
          )}
          {tagWord !== null && (
            <span
              data-testid="account-state"
              className={cn('flex-none text-caption whitespace-nowrap', NEEDS_YOU_INK)}
            >
              {tagWord}
            </span>
          )}
          {inSettings && pausedWord !== null && <AccountTag>{pausedWord}</AccountTag>}
          {tags}
        </span>
        {!inSettings && sideWord !== null && <AccountSideWord word={sideWord} />}
        {aside !== undefined && <span className="-my-1 flex flex-none items-center">{aside}</span>}
      </span>
      {(showDetail || showUsage || (inSettings && sideWord !== null)) && (
        <span className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1">
          {showDetail && (
            <span
              data-testid="account-hosts"
              className="flex min-w-0 flex-auto flex-col items-start gap-y-0.5"
            >
              {note !== '' && (
                <span
                  data-testid="account-identity-note"
                  className="max-w-full min-w-0 truncate text-caption text-content-secondary"
                  title={note}
                >
                  {note}
                </span>
              )}
              {where !== undefined &&
                working?.map((place) => (
                  <HostLabel
                    key={place.host.id}
                    host={place.host}
                    hosts={where.hosts}
                    className="max-w-full"
                  />
                ))}
            </span>
          )}
          {inSettings && sideWord !== null && <AccountSideWord word={sideWord} />}
          {showUsage && (
            <span
              data-testid="account-usage"
              className="relative ml-auto flex min-w-0 max-w-full items-center"
            >
              <UsageWindows vendor={vendor} account={account} />
            </span>
          )}
        </span>
      )}
      {lines.length + (where?.pending?.lines.length ?? 0) > 0 && (
        <span className="flex min-w-0 flex-col gap-1">
          {lines}
          {where?.pending?.lines}
        </span>
      )}
      {inSettings && accountVendorSignsInOncePerRunner(vendor) && (
        <span data-testid="account-one-per-runner" className="text-caption text-content-secondary">
          {t('每台执行机只能登录一个 {vendor} 账号', { vendor: VENDOR_MARKS[vendor].name })}
        </span>
      )}
      {footer !== undefined && footer !== false && <span className="flex min-w-0">{footer}</span>}
    </span>
  );
}

function AccountSideWord({ word }: { word: string }) {
  return (
    <span
      data-testid="account-state"
      className="relative ml-auto flex-none text-caption whitespace-nowrap text-content-secondary"
    >
      {word}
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

export function AccountEmptyLine({ detected }: { detected?: MachineDetectedLogin }) {
  const { t } = useI18n();
  return (
    <span className="grid min-w-0 flex-1 grid-cols-[1rem_minmax(0,1fr)] items-center gap-x-2">
      <span />
      <span className="truncate text-ui text-content-secondary">
        {detected === undefined
          ? t('暂无已登录的账号')
          : detected.identity === undefined
            ? t('已检测到登录，点击导入')
            : t('已检测到 {name} 的登录，点击导入', { name: detected.identity })}
      </span>
    </span>
  );
}
