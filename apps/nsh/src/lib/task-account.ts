import { t } from "../i18n";
import {
  type AccountSwitchUnavailableReason,
  evaluateAccountSwitchAvailability,
} from "../../../../packages/shared/src/models/account-switch-eligibility";
import {
  ACCOUNT_SWITCH_EVENT,
  accountVendorOfProvider,
  accountVendorSignsInOncePerRunner,
  type AccountSwitchRecord,
  accountSwitchRecordSchema,
  isAccountVendor,
  isQuotaOrRateLimitError,
} from "../../../../packages/shared/src/models/runner-accounts";
import { activeQuotaHoldUntil, usesPerModelQuotaHolds } from "../../../../packages/shared/src/models/account-quota-scope";
import { normalizeModelDisplayName } from "../../../../packages/shared/src/models/model-display";
import type {
  CairnMachine,
  CairnOarSession,
  CairnTodo,
  MachineAccountEntry,
  MachineVendorAccounts,
  OarStreamRecord,
} from "../api/types";
import { selectAccountHostById } from "./accounts";
import { deviceName, providerName } from "./format";

export type TaskAccountStatus = "unsupported" | "offline" | "no-other-account" | "switchable";

export interface TaskAccountState {
  status: TaskAccountStatus;
  sessionId: string | null;
  sessionStatus: string | null;
  hostId: string | null;
  hostName: string;
  host: CairnMachine | null;
  online: boolean;
  vendor: string | null;
  vendorLabel: string;
  model: string | null;
  slot: MachineVendorAccounts | null;
  currentAccountId: string | null;
  currentAccountLabel: string;
  accounts: MachineAccountEntry[];
  otherAccounts: MachineAccountEntry[];
  eligibleSpares: MachineAccountEntry[];
  unavailableReason: AccountSwitchUnavailableReason | null;
  canSignIn: boolean;
  rateLimited: boolean;
  switching: boolean;
  latestSwitch: AccountSwitchRecord | null;
  latestActiveSwitch: AccountSwitchRecord | null;
  modelId?: string | null;
  modelLabel?: string | null;
  singleModelLimited?: boolean;
}

export function canSignInAnotherAccount(state: Pick<TaskAccountState, "vendor" | "accounts" | "canSignIn">): boolean {
  if (!state.canSignIn) return false;
  if (state.vendor && accountVendorSignsInOncePerRunner(state.vendor) && state.accounts.length > 0) {
    return false;
  }
  return true;
}

function activeEpochOf(
  session: CairnOarSession | null,
  records: readonly OarStreamRecord[],
): number {
  let max = typeof session?.runEpoch === "number" && session.runEpoch > 0 ? session.runEpoch : 0;
  for (const rec of records) {
    if (typeof rec.runEpoch === "number" && rec.runEpoch > max) max = rec.runEpoch;
  }
  return max;
}

export function accountSwitchRecordOf(rec: OarStreamRecord): AccountSwitchRecord | null {
  if (rec.kind !== "lifecycle") return null;
  const payload = rec.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (payload.event !== ACCOUNT_SWITCH_EVENT) return null;
  return accountSwitchRecordSchema.safeParse(payload).data ?? null;
}

export function taskAccountSwitchStoppedReason(
  state: Pick<TaskAccountState, "latestActiveSwitch">,
  automaticSwitchingEnabled: boolean | null,
): string | null {
  const latest = state.latestActiveSwitch;
  if ((latest?.state === "blocked" || latest?.state === "aborted") && latest.reason && latest.reason !== "no-account") {
    return latest.reason;
  }
  if (automaticSwitchingEnabled === false) return "setting-disabled";
  return null;
}

export function isTaskAccountSwitching(
  state: Pick<
    TaskAccountState,
    "switching" | "online" | "eligibleSpares" | "sessionStatus" | "latestActiveSwitch" | "rateLimited"
  >,
  automaticSwitchingEnabled: boolean | null,
): boolean {
  return (
    state.switching ||
    (automaticSwitchingEnabled === true &&
      state.online &&
      state.eligibleSpares.length > 0 &&
      state.sessionStatus !== "rate_limited" &&
      taskAccountSwitchStoppedReason(state, automaticSwitchingEnabled) === null &&
      state.rateLimited)
  );
}

export function latestAccountSwitch(
  records: readonly OarStreamRecord[],
  epoch?: number,
): AccountSwitchRecord | null {
  let latest: AccountSwitchRecord | null = null;
  for (const rec of records) {
    if (epoch !== undefined && rec.runEpoch !== epoch) continue;
    const parsed = accountSwitchRecordOf(rec);
    if (parsed) latest = parsed;
  }
  return latest;
}

export function isSessionRateLimited(
  session: CairnOarSession | null,
  records: readonly OarStreamRecord[],
): boolean {
  if (session?.status === "rate_limited") return true;
  const activeEpoch = activeEpochOf(session, records);
  let unsettled = false;
  for (const rec of records) {
    if (activeEpoch > 0 && rec.runEpoch !== activeEpoch) continue;
    const sw = accountSwitchRecordOf(rec);
    if (sw?.state === "switched") {
      unsettled = false;
    } else if (
      rec.kind === "lifecycle" &&
      (rec.payload?.event === "turn_started" ||
        rec.payload?.event === "turn_active" ||
        rec.payload?.event === "opened" ||
        rec.payload?.event === "control_accepted")
    ) {
      unsettled = false;
    } else if (
      rec.kind === "user" ||
      rec.kind === "assistant" ||
      rec.kind === "thinking" ||
      rec.kind === "tool"
    ) {
      unsettled = false;
    } else if (rec.kind === "error" && isQuotaOrRateLimitError(rec.payload)) {
      unsettled = true;
    }
  }
  return unsettled;
}

export function accountDisplayName(
  account: Pick<MachineAccountEntry, "id" | "label" | "identity"> | null | undefined,
  fallbackId?: string | null,
): string {
  const label = account?.label?.trim();
  if (label) return label;
  const identity = account?.identity?.trim();
  if (identity) return identity;
  return account?.id ?? fallbackId ?? "";
}

export function accountLoginModeFor(
  vendor: string,
  slot: MachineVendorAccounts | null | undefined,
): "import" | "replace" | undefined {
  if (slot?.detected) return "import";
  if (slot?.accounts?.length && accountVendorSignsInOncePerRunner(vendor)) return "replace";
  return undefined;
}

export function resolveTaskAccountState(input: {
  session: CairnOarSession | null;
  todo: CairnTodo | null;
  machines: readonly CairnMachine[];
  serverHost: CairnMachine | null;
  records: readonly OarStreamRecord[];
  now?: number;
}): TaskAccountState {
  const sessionId = input.session?.id ?? input.todo?.oarSessionId ?? null;
  const sessionStatus = input.session?.status ?? null;
  const runtime = input.session?.runtime ?? input.todo?.execution?.runtime ?? null;
  const vendor = input.session?.account?.vendor ?? accountVendorOfProvider(runtime);
  const vendorLabel = vendor ? providerName(vendor) : "";
  const model = input.session?.model?.trim() || input.todo?.execution?.modelId?.trim() || null;
  const activeEpoch = activeEpochOf(input.session, input.records);
  const latestSwitch = latestAccountSwitch(input.records);
  const latestActiveSwitch =
    activeEpoch > 0 ? latestAccountSwitch(input.records, activeEpoch) : latestSwitch;
  const rateLimited = isSessionRateLimited(input.session, input.records);
  const switching =
    Boolean(input.session?.switchingAccount) ||
    (latestActiveSwitch?.state === "switching" && sessionStatus !== "rate_limited");

  if (!sessionId || !vendor) {
    return {
      status: "unsupported",
      sessionId,
      sessionStatus,
      hostId: null,
      hostName: "",
      host: null,
      online: false,
      vendor: null,
      vendorLabel: "",
      model,
      slot: null,
      currentAccountId: null,
      currentAccountLabel: "",
      accounts: [],
      otherAccounts: [],
      eligibleSpares: [],
      unavailableReason: null,
      canSignIn: false,
      rateLimited: false,
      switching: false,
      latestSwitch,
      latestActiveSwitch,
    };
  }

  const hostId = input.session?.machineId ?? input.todo?.execution?.machineId ?? null;
  const host = selectAccountHostById(input.machines, input.serverHost, hostId);
  const hostName = host ? deviceName(host) : (hostId ?? t("taskAccount.runnerFallback"));
  const online = Boolean(host?.online);
  const slot = host?.capabilities?.accounts?.[vendor] ?? null;
  const accounts = slot?.accounts ?? [];

  const currentAccountId =
    latestSwitch?.state === "switched" && latestSwitch.toAccountId
      ? latestSwitch.toAccountId
      : (input.session?.account?.accountId ?? slot?.activeAccountId ?? null);

  const currentEntry = currentAccountId
    ? (accounts.find((a) => a.id === currentAccountId) ?? null)
    : null;
  const currentAccountLabel = accountDisplayName(currentEntry, currentAccountId) || vendorLabel;
  const otherAccounts = accounts.filter((a) => a.id !== currentAccountId);
  const availability = evaluateAccountSwitchAvailability({
    vendor: isAccountVendor(vendor) ? vendor : null,
    model: model ?? undefined,
    online,
    accounts,
    currentAccountId,
    now: input.now ?? Date.now(),
  });
  const canSignIn = Boolean(host && online && (slot?.detected || slot?.canSignIn !== false));
  const modelId = input.todo?.execution?.modelId ?? null;
  const modelLabel = modelId ? normalizeModelDisplayName(modelId, modelId) : null;
  const now = Date.now();
  const singleModelLimited = Boolean(
    rateLimited &&
      modelId &&
      usesPerModelQuotaHolds(vendor as Parameters<typeof usesPerModelQuotaHolds>[0]) &&
      currentEntry &&
      currentEntry.state !== "limited" &&
      activeQuotaHoldUntil(currentEntry, "limitedUntil", null, now, modelId) !== undefined,
  );

  let status: TaskAccountStatus;
  if (!host || !online) {
    status = "offline";
  } else if (otherAccounts.length > 0) {
    status = "switchable";
  } else {
    status = "no-other-account";
  }

  return {
    status,
    sessionId,
    sessionStatus,
    hostId,
    hostName,
    host,
    online,
    vendor,
    vendorLabel,
    model,
    slot,
    currentAccountId,
    currentAccountLabel,
    accounts,
    otherAccounts,
    eligibleSpares: availability.eligibleSpares,
    unavailableReason: availability.unavailableReason,
    canSignIn,
    rateLimited,
    switching,
    latestSwitch,
    latestActiveSwitch,
    modelId,
    modelLabel,
    singleModelLimited,
  };
}

