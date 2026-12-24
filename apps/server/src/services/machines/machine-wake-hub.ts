import { randomBytes } from 'node:crypto';
import type {
  AccountLoginMode,
  AccountVendor,
  AcpAgentSpec,
  ComputerCall,
  ComputerScreenRequest,
  DesiredHarnessVersions,
  MachineStreamEvent,
  ManagedUpdateRuntime,
  WorkspaceFileRawReadEvent,
  WorkspaceFileReadEvent,
  WorkspaceTestMergeEvent,
} from '@cairn/shared';

export const MACHINE_OFFLINE_GRACE_MS = 45_000;

export const MACHINE_STARTING_MS = 45_000;

export type PresenceAdmission = 'online' | 'seen' | 'ignore';

interface MachineGrace {
  connectionId: string;
  timer: ReturnType<typeof setTimeout>;
  presenceSinceDrop: boolean;
}

export class MachineWakeHub {
  private readonly graces = new Map<string, MachineGrace>();
  private readonly starting = new Map<string, number>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly streams = new Map<string, Set<(ev: MachineStreamEvent) => void>>();
  private readonly stopListeners = new Map<string, Set<() => void>>();
  private readonly disconnectListeners = new Set<(machineId: string) => void>();
  private readonly connectListeners = new Set<(machineId: string) => void>();
  private readonly wakeSeqs = new Map<string, number>();
  private readonly streamsByMachine = new Map<
    string,
    {
      teamId: string;
      connectionId: string;
      // The computer the runner's stream comes from (`peerHostOf`), null when it cannot be told.
      peerHost: string | null;
      send: (ev: MachineStreamEvent) => void;
      close: () => void;
      release: () => void;
    }
  >();

  constructor(private readonly offlineGraceMs: number = MACHINE_OFFLINE_GRACE_MS) {}

  wakeSeq(teamId: string): number {
    return this.wakeSeqs.get(teamId) ?? 0;
  }

  waitWake(
    teamId: string,
    timeoutMs: number,
    signal?: AbortSignal,
    sinceSeq?: number,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      if (sinceSeq !== undefined && this.wakeSeq(teamId) > sinceSeq) {
        resolve(true);
        return;
      }
      let settled = false;
      let set = this.waiters.get(teamId);
      if (!set) {
        set = new Set();
        this.waiters.set(teamId, set);
      }
      const holder = set;
      const cleanup = () => {
        holder.delete(fn);
        if (holder.size === 0) this.waiters.delete(teamId);
        signal?.removeEventListener('abort', onAbort);
      };
      const settle = (woken: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(woken);
      };
      const fn = () => settle(true);
      const onAbort = () => settle(false);
      const timer = setTimeout(() => settle(false), timeoutMs);
      holder.add(fn);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  wake(teamId: string): void {
    this.wakeSeqs.set(teamId, (this.wakeSeqs.get(teamId) ?? 0) + 1);
    for (const send of this.streams.get(teamId) ?? []) {
      try {
        send({ type: 'wake' });
      } catch (err) {
        console.warn('[machine-wake-hub] failed to send wake event', {
          teamId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const fn of [...(this.waiters.get(teamId) ?? [])]) fn();
  }

  subscribe(teamId: string, send: (ev: MachineStreamEvent) => void): () => void {
    let set = this.streams.get(teamId);
    if (!set) {
      set = new Set();
      this.streams.set(teamId, set);
    }
    set.add(send);
    return () => {
      set?.delete(send);
      if (set && set.size === 0) this.streams.delete(teamId);
    };
  }

  subscribeMachine(
    teamId: string,
    machineId: string,
    send: (ev: MachineStreamEvent) => void,
    close: () => void = () => {},
    peerHost: string | null = null,
  ): () => void {
    this.revokeMachine(machineId);
    this.starting.delete(machineId);
    const connectionId = randomBytes(16).toString('base64url');
    const unsubscribeTeam = this.subscribe(teamId, send);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      unsubscribeTeam();
      const cur = this.streamsByMachine.get(machineId);
      if (cur && cur.send === send) {
        this.streamsByMachine.delete(machineId);
        for (const listener of this.disconnectListeners) listener(machineId);
      }
    };
    this.streamsByMachine.set(machineId, { teamId, connectionId, peerHost, send, close, release });
    for (const listener of this.connectListeners) listener(machineId);
    return release;
  }

  connectionId(machineId: string): string | undefined {
    return this.streamsByMachine.get(machineId)?.connectionId;
  }

  // The team's connected runner on the computer `peerHost` names, when exactly one is; two runners behind one address
  // cannot be told apart, so they name none.
  machineAt(teamId: string, peerHost: string): string | null {
    const found = [...this.streamsByMachine.entries()].filter(
      ([, entry]) => entry.teamId === teamId && entry.peerHost === peerHost,
    );
    return found.length === 1 ? (found[0]?.[0] ?? null) : null;
  }

  dropConnection(machineId: string, connectionId: string, onExpire: () => void): boolean {
    if (this.streamsByMachine.get(machineId)?.connectionId !== connectionId) return false;
    this.releaseMachine(machineId);
    this.cancelGrace(machineId);
    const timer = setTimeout(() => {
      if (this.graces.get(machineId)?.connectionId !== connectionId) return;
      if (this.streamsByMachine.has(machineId)) return;
      this.graces.delete(machineId);
      onExpire();
    }, this.offlineGraceMs);
    this.graces.set(machineId, { connectionId, timer, presenceSinceDrop: false });
    return true;
  }

  endConnection(machineId: string, connectionId: string): boolean {
    const current = this.streamsByMachine.get(machineId)?.connectionId === connectionId;
    const grace = this.graces.get(machineId)?.connectionId === connectionId;
    if (!current && !grace) return false;
    const entry = current ? this.streamsByMachine.get(machineId) : undefined;
    if (entry) {
      this.releaseMachine(machineId);
      try {
        entry.close();
      } catch (err) {
        console.warn('[machine-wake-hub] failed to close replaced stream', {
          machineId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.cancelGrace(machineId);
    return true;
  }

  cancelGrace(machineId: string): void {
    const grace = this.graces.get(machineId);
    if (!grace) return;
    clearTimeout(grace.timer);
    this.graces.delete(machineId);
  }

  admitPresence(machineId: string, connectionId: string | null | undefined): PresenceAdmission {
    const grace = this.graces.get(machineId);
    if (connectionId === undefined) {
      if (grace) grace.presenceSinceDrop = true;
      return 'online';
    }
    if (connectionId === null) return 'seen';
    if (this.streamsByMachine.get(machineId)?.connectionId === connectionId) return 'online';
    if (grace?.connectionId === connectionId) {
      grace.presenceSinceDrop = true;
      return 'seen';
    }
    return 'ignore';
  }

  silentSinceDrop(machineId: string): boolean {
    const grace = this.graces.get(machineId);
    return grace !== undefined && !grace.presenceSinceDrop;
  }

  revokeMachine(machineId: string): void {
    this.cancelGrace(machineId);
    this.starting.delete(machineId);
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return;
    this.streamsByMachine.delete(machineId);
    for (const listener of this.disconnectListeners) listener(machineId);
    entry.release();
    try {
      entry.send({ type: 'shutdown' });
    } catch (err) {
      console.warn('[machine-wake-hub] failed to send shutdown event', {
        machineId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      entry.close();
    } catch (err) {
      console.warn('[machine-wake-hub] failed to close stream on shutdown', {
        machineId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  pushAccountLoginStart(
    machineId: string,
    params: {
      loginId: string;
      vendor: AccountVendor;
      label?: string;
      accountId?: string;
      mode?: AccountLoginMode;
    },
  ): boolean {
    return this.sendToMachine(machineId, {
      type: 'machine.account.login.start',
      loginId: params.loginId,
      vendor: params.vendor,
      ...(params.label !== undefined ? { label: params.label } : {}),
      ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
    });
  }

  pushAccountLoginCode(machineId: string, loginId: string, code: string): boolean {
    return this.sendToMachine(machineId, { type: 'machine.account.login.code', loginId, code });
  }

  pushAccountLoginCancel(machineId: string, loginId: string): boolean {
    return this.sendToMachine(machineId, { type: 'machine.account.login.cancel', loginId });
  }

  sendToMachine(machineId: string, ev: MachineStreamEvent): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send(ev);
      return true;
    } catch {
      return false;
    }
  }

  pushWorkspaceFileRead(
    teamId: string,
    machineId: string,
    connectionId: string,
    event: WorkspaceFileReadEvent,
  ): boolean {
    const entry = this.streamsByMachine.get(machineId);
    return (
      entry?.teamId === teamId &&
      entry.connectionId === connectionId &&
      this.sendToMachine(machineId, event)
    );
  }

  pushWorkspaceTestMerge(
    teamId: string,
    machineId: string,
    connectionId: string,
    event: WorkspaceTestMergeEvent,
  ): boolean {
    const entry = this.streamsByMachine.get(machineId);
    return (
      entry?.teamId === teamId &&
      entry.connectionId === connectionId &&
      this.sendToMachine(machineId, event)
    );
  }

  pushWorkspaceFileRawRead(
    teamId: string,
    machineId: string,
    connectionId: string,
    event: WorkspaceFileRawReadEvent,
  ): boolean {
    const entry = this.streamsByMachine.get(machineId);
    return (
      entry?.teamId === teamId &&
      entry.connectionId === connectionId &&
      this.sendToMachine(machineId, event)
    );
  }

  isConnected(machineId: string): boolean {
    return this.streamsByMachine.has(machineId);
  }

  isReconnecting(machineId: string): boolean {
    return !this.streamsByMachine.has(machineId) && this.graces.has(machineId);
  }

  beginStarting(machineId: string, now: number): void {
    if (this.starting.has(machineId)) return;
    this.starting.set(machineId, now);
  }

  isStarting(machineId: string, now: number): boolean {
    const since = this.starting.get(machineId);
    return since !== undefined && now - since < MACHINE_STARTING_MS;
  }

  expireStarting(now: number): string[] {
    const expired: string[] = [];
    for (const [machineId, since] of this.starting) {
      if (now - since < MACHINE_STARTING_MS) continue;
      this.starting.delete(machineId);
      expired.push(machineId);
    }
    return expired;
  }

  pushComputer(machineId: string, call: ComputerCall): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({ type: 'computer', call });
      return true;
    } catch {
      return false;
    }
  }

  onStop(stepId: string, listener: () => void): () => void {
    let set = this.stopListeners.get(stepId);
    if (!set) {
      set = new Set();
      this.stopListeners.set(stepId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.stopListeners.delete(stepId);
    };
  }

  onDisconnect(listener: (machineId: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  onConnect(listener: (machineId: string) => void): () => void {
    this.connectListeners.add(listener);
    return () => {
      this.connectListeners.delete(listener);
    };
  }

  pushComputerScreen(machineId: string, channel: ComputerScreenRequest): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({ type: 'computer.screen', channel });
      return true;
    } catch {
      return false;
    }
  }

  pushRuntimeUpdate(machineId: string, runtime: ManagedUpdateRuntime): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({ type: 'runtime.update', runtime });
      return true;
    } catch {
      return false;
    }
  }

  pushRuntimeUpdateCheck(machineId: string, runtime?: ManagedUpdateRuntime): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({
        type: 'runtime.check-updates',
        ...(runtime !== undefined ? { runtime } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  pushRuntimeReconcile(
    machineId: string,
    desiredHarnessVersions?: DesiredHarnessVersions,
  ): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({
        type: 'runtime.reconcile',
        ...(desiredHarnessVersions !== undefined ? { desiredHarnessVersions } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  pushCleanBrokenSymlinks(machineId: string): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({ type: 'machine.sync.clean_broken_symlinks' });
      return true;
    } catch {
      return false;
    }
  }

  pushAcpAgentAdd(machineId: string, agent: AcpAgentSpec): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({ type: 'acp.agent.add', agent });
      return true;
    } catch {
      return false;
    }
  }

  pushAcpAgentRemove(machineId: string, agentId: string): boolean {
    const entry = this.streamsByMachine.get(machineId);
    if (!entry) return false;
    try {
      entry.send({ type: 'acp.agent.remove', agentId });
      return true;
    } catch {
      return false;
    }
  }

  releaseMachine(machineId: string): void {
    if (this.streamsByMachine.delete(machineId)) {
      for (const listener of this.disconnectListeners) listener(machineId);
    }
  }

  streamCount(teamId: string): number {
    return this.streams.get(teamId)?.size ?? 0;
  }
}
