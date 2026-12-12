import { cn } from 'cn';
import { CheckIcon } from 'lucide-react';
import { type KeyboardEvent, useState } from 'react';
import { useMachines } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { ICON_BTN_ICON, IconTooltip, PANE_ICON_BTN } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { toastError } from '../components/ui/toaster.js';
import {
  type DesktopHostBridge,
  type DesktopHostConnection,
  type DesktopHostStatus,
  switchDesktopHost,
} from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { X } from '../icons/index.js';
import { hostChangeCopy } from './desktop-host-confirm.js';
import {
  addRemoteHost,
  moveDataToHost,
  pairAndAddRemoteHost,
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

// Where the app can go from the current host: from this computer, any saved host or a new address; from a remote host,
// back to this computer only.
export function hostChangeTargets(status: DesktopHostStatus): {
  saved: DesktopHostConnection[];
  canAdd: boolean;
} {
  const current = status.connections.find((conn) => conn.id === status.activeId);
  const onRemote = current?.kind === 'remote';
  return {
    saved: status.connections.filter(
      (conn) => conn.id !== status.activeId && (!onRemote || conn.kind === 'local'),
    ),
    canAdd: !onRemote,
  };
}

// Restarts the app on a saved host. 更换 below is the only caller (biome plugin no-host-switch).
const switchTo = async (id: string | null) => {
  if (id !== null) await switchDesktopHost(id);
};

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
}: {
  open: boolean;
  status: DesktopHostStatus;
  bridge: DesktopHostBridge;
  onClose: () => void;
  onStatus: (next: DesktopHostStatus) => void;
  overGate?: boolean;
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
  const choice = picked !== null && options.includes(picked) ? picked : (options[0] ?? null);
  const labelOf = (conn: DesktopHostConnection) => (conn.kind === 'local' ? t('本机') : conn.name);

  // From this computer to a new address that carries a pairing link, 更换 first moves this computer's data to the new
  // host (only when it has none) and makes this computer its runner; every other change only connects.
  const onLocal = status.connections.find((conn) => conn.id === status.activeId)?.kind === 'local';
  const parsedAddress = choice === NEW_ADDRESS ? parseRemoteHostOrigin(address) : null;
  const pairing = onLocal ? (parsedAddress?.pairing ?? null) : null;
  const step = moveStep !== null && moveStep.address === address.trim() ? moveStep : null;
  const { live, teamId } = useLiveData();
  const machinesQ = useMachines(teamId, live && open && onLocal);
  const runnerName = machinesQ.data?.find((machine) => machine.kind === 'local')?.name;
  const note =
    pairing === null ? copy.note : step?.outcome === 'has-data' ? copy.hasDataNote : copy.moveNote;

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
    let failure = t('连接远程主机失败，请检查地址后重试。');
    try {
      if (current.outcome === null) {
        const token =
          current.token ?? (await pairRemoteHost({ ...parsed, pairing: link }, parsed.defaultName));
        current = { ...current, token };
        setMoveStep(current);
        failure = t('数据未能搬到新主机，请重试。');
        const result = await moveDataToHost({
          targetOrigin: parsed.origin,
          targetAuthToken: token,
          runnerName,
        });
        current = { ...current, outcome: result.moved ? 'moved' : 'has-data' };
        setMoveStep(current);
        if (!result.moved) {
          setBusy(false);
          return;
        }
      }
      failure = t('更换主机失败，请重试。');
      await switchTo(await addRemoteHost(bridge, { url: parsed.origin, name: parsed.defaultName }));
    } catch (err) {
      toastError(failure, err);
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
    try {
      await switchTo(
        choice === NEW_ADDRESS ? await pairAndAddRemoteHost(bridge, { url: address }) : choice,
      );
    } catch (err) {
      toastError(
        choice === NEW_ADDRESS
          ? t('连接远程主机失败，请检查地址后重试。')
          : t('更换主机失败，请重试。'),
        err,
      );
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await bridge.removeRemote(id);
      if (next !== null) onStatus(next);
    } catch (err) {
      toastError(t('移除远程主机失败，请重试。'), err);
    } finally {
      setBusy(false);
    }
  };

  const pick = (id: string) => {
    setPicked(id);
    setError(null);
  };

  const row = (id: string, label: string, origin: string | null, removeLabel: string | null) => (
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
        className="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 rounded-(--radius-control) px-3 py-2 has-[:focus-visible]:[outline:var(--focus-width)_solid_var(--focus-ring)] has-[:focus-visible]:-outline-offset-2"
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
        <span className="max-w-full truncate text-ui text-foreground">{label}</span>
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
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void change();
  };

  return (
    <DialogShell
      open={open}
      title={copy.title}
      size="s"
      onClose={close}
      {...(overGate ? { zIndex: 'calc(var(--z-gate) + 2)', stacked: true } : {})}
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
        <p className="m-0 text-ui text-content-secondary">{note}</p>
        {options.length > 1 ? (
          <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
            <legend className="sr-only">{copy.title}</legend>
            {saved.map((conn) =>
              row(
                conn.id,
                labelOf(conn),
                hostOriginOf(conn.url),
                conn.kind === 'remote' ? t('移除 {name}', { name: conn.name }) : null,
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
              <span className="text-ui text-foreground">{labelOf(saved[0])}</span>
              {hostOriginOf(saved[0].url) !== null && (
                <span className="text-ui text-content-secondary">{hostOriginOf(saved[0].url)}</span>
              )}
            </div>
          )
        )}
        {(choice === NEW_ADDRESS || error !== null) && (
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
