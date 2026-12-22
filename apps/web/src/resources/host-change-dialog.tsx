import { cn } from 'cn';
import { CheckIcon } from 'lucide-react';
import { type KeyboardEvent, useEffect, useState } from 'react';
import { useMachines } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { ICON_BTN_ICON, IconTooltip, PANE_ICON_BTN } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { toastError } from '../components/ui/toaster.js';
import {
  type DesktopHostBridge,
  type DesktopHostConnection,
  type DesktopHostStatus,
  type DesktopHostTransition,
  onDesktopHostTransition,
  switchDesktopHost,
} from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { X } from '../icons/index.js';
import { isImeComposing } from '../lib/ime.js';
import { invalidateCachedHostStatus, writeCachedHostStatus } from './desktop-host-cache.js';
import { hostChangeCopy } from './desktop-host-confirm.js';
import { deduplicateLanHosts, useLanDiscovery } from './lan-discovery.js';
import {
  addRemoteHost,
  moveDataToHost,
  pairRemoteHost,
  parseRemoteHostOrigin,
  remoteHostAddressError,
} from './remote-host.js';

const NEW_ADDRESS = 'new-address';

// The move step for one new address (m1): the device token from its pairing link (the code works once, so a retry
// reuses it), then what the new host answered. `null` outcome: not moved yet.
interface MoveStep {
  address: string;
  token: string | null;
  outcome: 'moved' | 'has-data' | null;
}

// A host's address as people read it: its origin, never the page path or pairing link it was saved from.
export const hostOriginOf = (url: string | null) =>
  url === null ? null : (parseRemoteHostOrigin(url)?.origin ?? null);

export function hostChangeTargets(status: DesktopHostStatus): {
  saved: DesktopHostConnection[];
  canAdd: boolean;
} {
  return {
    saved: status.connections.filter((conn) => conn.id !== status.activeId),
    canAdd: true,
  };
}

// Restarts the app on a saved host. 更换 below is the only caller (biome plugin no-host-switch).
// A host the shell did not save throws, so the caller shows the failure and releases 更换.
const switchTo = async (bridge: DesktopHostBridge, id: string | null, pressedAtMs: number) => {
  if (id === null) throw new Error('the desktop shell did not save the host');
  const next = await switchDesktopHost(id, pressedAtMs);
  if (next !== null) writeCachedHostStatus(bridge, next);
  else invalidateCachedHostStatus(bridge);
};

// From the press of 更换 until the new host's page is up: the dialog's own steps (pairing, moving this computer's data),
// `ownDone` of them finished, then the shell's steps as it reports them.
interface Progress {
  name: string;
  pressedAtMs: number;
  own: string[];
  ownDone: number;
}

// A step with no progress for this long says what it waits for, as the startup page does.
const STALL_MS = 20_000;

type StepState = 'done' | 'current' | 'pending';

function ProgressSteps({ labels, current }: { labels: string[]; current: number }) {
  const stateOf = (i: number): StepState =>
    i < current ? 'done' : i === current ? 'current' : 'pending';
  return (
    <ol
      data-testid="host-change-progress"
      className="m-0 flex min-w-0 list-none flex-col gap-1 p-0"
    >
      {labels.map((label, i) => (
        <li
          // A step's place is its identity: the list only ever grows at its end.
          key={i}
          data-testid="host-change-step"
          data-state={stateOf(i)}
          aria-current={stateOf(i) === 'current' ? 'step' : undefined}
          className={cn(
            'flex min-w-0 items-center gap-2 px-3 py-1 text-ui',
            stateOf(i) === 'current' ? 'text-foreground' : 'text-content-secondary',
          )}
        >
          <span aria-hidden="true" className="flex size-4 flex-none items-center justify-center">
            {stateOf(i) === 'done' && <CheckIcon className="size-4" strokeWidth={1.75} />}
            {stateOf(i) === 'current' && <BrandGlyph className="size-4" />}
          </span>
          <span className="min-w-0 truncate">{label}</span>
        </li>
      ))}
    </ol>
  );
}

/**
 * The one way the desktop app moves to another host: pick a saved host, this computer or a new address, then 更换.
 * Nothing else switches hosts, so a stray click never restarts the app somewhere else. `overGate`: opened from the
 * sign-in gate, it sits over the gate and dims it.
 */
export function HostChangeDialog({
  open,
  status,
  bridge,
  onClose,
  onStatus,
  overGate = false,
  returnFocusTo,
}: {
  open: boolean;
  status: DesktopHostStatus;
  bridge: DesktopHostBridge;
  onClose: () => void;
  onStatus: (next: DesktopHostStatus) => void;
  overGate?: boolean;
  returnFocusTo?: HTMLElement;
}) {
  const { t } = useI18n();
  const copy = hostChangeCopy(t);
  const { saved, canAdd } = hostChangeTargets(status);
  const options = [...saved.map((conn) => conn.id), ...(canAdd ? [NEW_ADDRESS] : [])];
  const [picked, setPicked] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moveStep, setMoveStep] = useState<MoveStep | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [shellSteps, setShellSteps] = useState<DesktopHostTransition | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const choice = picked !== null && options.includes(picked) ? picked : (options[0] ?? null);
  const labelOf = (conn: DesktopHostConnection) =>
    conn.kind === 'local' ? t('本机') : (hostOriginOf(conn.url) ?? conn.url ?? '');

  // From this computer to a new address that carries a pairing link, 更换 first moves this computer's data to the new
  // host (only when it has none) and makes this computer its runner; every other change only connects.
  const onLocal = status.connections.find((conn) => conn.id === status.activeId)?.kind === 'local';
  const parsedAddress = choice === NEW_ADDRESS ? parseRemoteHostOrigin(address) : null;
  const pairing = onLocal ? (parsedAddress?.pairing ?? null) : null;
  const step = moveStep !== null && moveStep.address === address.trim() ? moveStep : null;
  const { live, teamId } = useLiveData();
  const machinesQ = useMachines(teamId, live && open && onLocal);
  const lanDiscovery = useLanDiscovery({
    enabled: open && canAdd && progress === null,
    bridge,
    live,
  });
  const lanHosts = deduplicateLanHosts(lanDiscovery.hosts, {
    existingOrigins: status.connections.map((conn) => conn.url),
  });
  const localRunner = machinesQ.data?.find((machine) => machine.kind === 'local');
  const runnerName = localRunner === undefined ? undefined : localRunner.displayName;
  const note =
    pairing === null ? copy.note : step?.outcome === 'has-data' ? copy.hasDataNote : copy.moveNote;

  // The shell reports each step of the change; the seconds tick from the press.
  useEffect(() => {
    if (!open) return;
    return onDesktopHostTransition((next) => {
      if (next !== null) setShellSteps(next);
    });
  }, [open]);
  useEffect(() => {
    if (progress === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [progress]);

  const begin = (name: string, own: string[], ownDone = 0) => {
    const pressedAtMs = Date.now();
    setShellSteps(null);
    setNow(pressedAtMs);
    setProgress({ name, pressedAtMs, own, ownDone });
    return pressedAtMs;
  };

  // The shell answered and this page is still here (a change already under way took the press): 更换 works again.
  const settled = () => {
    setProgress(null);
    setBusy(false);
  };

  const close = () => {
    if (busy) return;
    setPicked(null);
    setAddress('');
    setError(null);
    setMoveStep(null);
    onClose();
  };

  // Pair, move, switch: each step runs once, so a retry after a failure picks up where it stopped. When the new host
  // already has data the dialog stays open and says so; the next 更换 only connects.
  const moveThenConnect = async (
    parsed: NonNullable<typeof parsedAddress>,
    link: NonNullable<typeof pairing>,
  ) => {
    let current: MoveStep = step ?? { address: address.trim(), token: null, outcome: null };
    const name = parsed.origin;
    const deviceName = new URL(parsed.origin).hostname;
    const pressedAtMs = begin(
      name,
      current.outcome === null
        ? [t('配对 {name}', { name }), t('把本机数据搬到 {name}', { name })]
        : [],
      current.token === null ? 0 : 1,
    );
    let failure = t('连接远程主机失败，请检查地址后重试。');
    try {
      if (current.outcome === null) {
        const token =
          current.token ?? (await pairRemoteHost(bridge, { ...parsed, pairing: link }, deviceName));
        current = { ...current, token };
        setMoveStep(current);
        setProgress((shown) => shown && { ...shown, ownDone: 1 });
        failure = t('数据未能搬到新主机，请重试。');
        const result = await moveDataToHost({
          targetOrigin: parsed.origin,
          targetAuthToken: token,
          runnerName,
        });
        current = { ...current, outcome: result.moved ? 'moved' : 'has-data' };
        setMoveStep(current);
        if (!result.moved) {
          setProgress(null);
          setBusy(false);
          return;
        }
        setProgress((shown) => shown && { ...shown, ownDone: 2 });
      }
      failure = t('更换主机失败，请重试。');
      await switchTo(bridge, await addRemoteHost(bridge, { url: parsed.origin }), pressedAtMs);
      settled();
    } catch (err) {
      toastError(failure, err);
      setProgress(null);
      setBusy(false);
    }
  };

  const change = async () => {
    if (busy || choice === null) return;
    // A new address and a host saved before remote hosts went https-only pass the same check.
    const target =
      choice === NEW_ADDRESS ? address : (saved.find((conn) => conn.id === choice)?.url ?? null);
    const refusal = target === null ? null : remoteHostAddressError(target, t);
    if (refusal !== null) {
      setError(refusal);
      return;
    }
    setBusy(true);
    if (parsedAddress !== null && pairing !== null) {
      await moveThenConnect(parsedAddress, pairing);
      return;
    }
    const savedTarget = saved.find((conn) => conn.id === choice);
    const pressedAtMs = begin(
      savedTarget === undefined ? (parsedAddress?.origin ?? address.trim()) : labelOf(savedTarget),
      [],
    );
    try {
      await switchTo(
        bridge,
        choice === NEW_ADDRESS ? await addRemoteHost(bridge, { url: address }) : choice,
        pressedAtMs,
      );
      settled();
    } catch (err) {
      toastError(
        choice === NEW_ADDRESS
          ? t('连接远程主机失败，请检查地址后重试。')
          : t('更换主机失败，请重试。'),
        err,
      );
      setProgress(null);
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await bridge.removeRemote(id);
      if (next !== null) {
        writeCachedHostStatus(bridge, next);
        onStatus(next);
      }
    } catch (err) {
      toastError(t('移除远程主机失败，请重试。'), err);
    } finally {
      setBusy(false);
    }
  };

  // What is happening, with the seconds since 更换; a shell step with no progress for 20 s says what it waits for.
  const statusLine = ({ name, pressedAtMs, own, ownDone }: Progress) => {
    const shell = ownDone >= own.length ? shellSteps : null;
    const seconds = t('{n} 秒', {
      n: Math.max(0, Math.floor((now - (shell?.startedAtMs ?? pressedAtMs)) / 1000)),
    });
    const step = shell?.steps[shell.current];
    const stalled = shell !== null && step !== undefined && now - shell.stepStartedAtMs > STALL_MS;
    return `${stalled ? step.waiting : t('正在更换到 {name}', { name })} · ${seconds}`;
  };

  const pick = (id: string) => {
    setPicked(id);
    setError(null);
  };

  const row = (
    id: string,
    label: string,
    origin: string | null,
    removeLabel: string | null,
    mono = false,
  ) => (
    <div
      key={id}
      className={cn(
        'flex items-center gap-1 rounded-(--radius-control) pr-1',
        // The chosen host is a chosen value: the grey highlight and a check, as in every Select (V40).
        choice === id && 'bg-(--menu-hover)',
      )}
    >
      <label
        data-testid="host-change-target"
        data-host-id={id}
        className="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 rounded-(--radius-control) px-3 py-2 has-[:focus-visible]:[outline:var(--focus-width)_solid_var(--focus-ring)] has-[:focus-visible]:-outline-offset-1 has-[:focus-visible]:shadow-(--focus-glow-inset)"
      >
        <input
          type="radio"
          name="host-change-target"
          value={id}
          checked={choice === id}
          disabled={busy}
          onChange={() => pick(id)}
          className="sr-only"
        />
        <span className={cn('max-w-full truncate text-ui text-foreground', mono && 'font-mono')}>
          {label}
        </span>
        {origin !== null && (
          <span className="max-w-full truncate text-ui text-content-secondary">{origin}</span>
        )}
      </label>
      {choice === id && (
        <CheckIcon
          aria-hidden="true"
          data-testid="host-change-check"
          className="mx-1.5 size-4 flex-none text-foreground"
        />
      )}
      {removeLabel !== null && (
        <IconTooltip
          label={removeLabel}
          side="bottom"
          trigger={
            <Button
              variant="ghost"
              size="icon"
              aria-label={removeLabel}
              data-testid="host-change-remove"
              disabled={busy}
              className={PANE_ICON_BTN}
              onClick={() => void remove(id)}
            />
          }
        >
          <X aria-hidden="true" className={ICON_BTN_ICON} strokeWidth={1.75} />
        </IconTooltip>
      )}
    </div>
  );

  const onAddressKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event) || event.key !== 'Enter') return;
    event.preventDefault();
    void change();
  };

  return (
    <DialogShell
      open={open}
      title={copy.title}
      size="s"
      busy={busy}
      onClose={close}
      {...(overGate ? { zIndex: 'calc(var(--z-gate) + 2)', stacked: true } : {})}
      {...(returnFocusTo !== undefined ? { returnFocusTo } : {})}
      footer={
        <>
          <Button variant="secondary" className={DIALOG_BUTTON} disabled={busy} onClick={close}>
            {t('取消')}
          </Button>
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            data-testid="host-change-confirm"
            disabled={busy}
            onClick={() => void change()}
          >
            {copy.confirmLabel}
          </Button>
        </>
      }
    >
      <div data-testid="host-change-dialog" className="flex min-w-0 flex-col gap-3">
        {progress === null ? (
          <p className="m-0 text-ui text-content-secondary">{note}</p>
        ) : (
          <p
            data-testid="host-change-status"
            className="m-0 truncate text-ui text-content-secondary"
          >
            {statusLine(progress)}
          </p>
        )}
        {progress !== null ? (
          <ProgressSteps
            labels={[
              ...progress.own,
              ...(shellSteps?.steps.map((s) => s.label) ?? [
                t('更换到 {name}', { name: progress.name }),
              ]),
            ]}
            current={
              progress.ownDone < progress.own.length
                ? progress.ownDone
                : progress.own.length + (shellSteps?.current ?? 0)
            }
          />
        ) : options.length > 1 ? (
          <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
            <legend className="sr-only">{copy.title}</legend>
            {saved.map((conn) =>
              row(
                conn.id,
                labelOf(conn),
                null,
                conn.kind === 'remote' ? t('移除 {name}', { name: labelOf(conn) }) : null,
                conn.kind === 'remote',
              ),
            )}
            {canAdd && row(NEW_ADDRESS, t('新地址'), null, null)}
          </fieldset>
        ) : (
          saved[0] !== undefined && (
            <div
              data-testid="host-change-target"
              data-host-id={saved[0].id}
              className="flex flex-col gap-0.5"
            >
              <span
                className={cn('text-ui text-foreground', saved[0].kind === 'remote' && 'font-mono')}
              >
                {labelOf(saved[0])}
              </span>
            </div>
          )
        )}
        {progress === null && canAdd && lanHosts.length > 0 && (
          <div
            data-testid="host-change-lan-hosts"
            className="flex min-w-0 flex-col gap-1.5 rounded-(--radius-control) border border-border bg-card p-2.5"
          >
            <span className="text-ui font-medium text-content-secondary">
              {t('局域网发现的 Cairn 主机')}
            </span>
            <div className="flex min-w-0 flex-col gap-1">
              {lanHosts.map((host) => (
                <button
                  key={host.instanceId}
                  type="button"
                  data-testid={`lan-host-${host.instanceId}`}
                  disabled={busy}
                  onClick={() => {
                    pick(NEW_ADDRESS);
                    setAddress(host.url);
                  }}
                  className="flex min-w-0 items-center justify-between gap-2 rounded-(--radius-control) px-2.5 py-1.5 text-left text-ui transition-colors hover:bg-(--menu-hover) focus-visible:[outline:var(--focus-width)_solid_var(--focus-ring)]"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate font-medium text-foreground">{host.hostName}</span>
                    <span className="truncate font-mono text-ui text-content-secondary">
                      {host.url}
                    </span>
                  </span>
                  <span className="shrink-0 text-ui text-content-secondary">{t('填入')}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {progress === null && (choice === NEW_ADDRESS || error !== null) && (
          <div className="flex flex-col gap-1">
            {choice === NEW_ADDRESS && (
              <Input
                value={address}
                onChange={(event) => {
                  setAddress(event.target.value);
                  setError(null);
                }}
                onKeyDown={onAddressKey}
                placeholder={t('主机地址，例如 https://studio-mac.tail4c2a.ts.net')}
                aria-label={t('主机地址')}
                aria-invalid={error !== null}
                spellCheck={false}
                data-testid="host-change-address"
                disabled={busy}
              />
            )}
            {error !== null && (
              <p role="alert" className="m-0 text-ui text-destructive">
                {error}
              </p>
            )}
          </div>
        )}
      </div>
    </DialogShell>
  );
}
