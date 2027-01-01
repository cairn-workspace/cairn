import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  accountVendorOfProvider,
} from "../../../../packages/shared/src/models/runner-accounts";
import type { CairnBootstrap, CairnMachine, CairnProject, SettingsSectionId } from "../api/types";
import { t } from "../i18n";
import { configuredProviderKeySet } from "./accounts";
import type { ShowToastOptions } from "./toast";

export interface ActiveRunnerModel {
  provider?: string | null;
  modelId?: string | null;
  label?: string | null;
}

export type RunnerSwitchWarning =
  | {
      kind: "offline";
      machineId: string;
      machineName: string;
    }
  | {
      kind: "missing-account";
      machineId: string;
      machineName: string;
      vendor: AccountVendor;
      vendorName: string;
      provider: string;
      modelLabel: string | null;
    };

export function resolveActiveRunnerModel(input: {
  project?: CairnProject | null;
  selectedModel?: ActiveRunnerModel | null;
  bootstrap?: CairnBootstrap | null;
}): ActiveRunnerModel | null {
  const override = input.project?.modelOverrides?.coordinator;
  if (override?.provider?.trim()) {
    return {
      provider: override.provider,
      modelId: override.modelId,
      label: override.label ?? override.modelId,
    };
  }
  if (input.selectedModel?.provider?.trim()) {
    return input.selectedModel;
  }
  const chiefModel = input.bootstrap?.coordinatorChief?.chief?.conversationModel;
  const resolvedChief = chiefModel?.choice ?? chiefModel?.next ?? chiefModel?.projectDefault;
  if (resolvedChief?.provider?.trim()) {
    return {
      provider: resolvedChief.provider,
      modelId: resolvedChief.modelId,
      label: resolvedChief.modelId,
    };
  }
  return null;
}

export function evaluateRunnerSwitchWarning(input: {
  machine: CairnMachine | null | undefined;
  activeModel: ActiveRunnerModel | null | undefined;
  configuredProviders?: readonly { id?: string; providerId?: string }[] | null | undefined;
}): RunnerSwitchWarning | null {
  const machine = input.machine;
  if (!machine) return null;
  const machineName = machine.name?.trim() || machine.hostname?.trim() || machine.id;
  if (!machine.online) {
    return {
      kind: "offline",
      machineId: machine.id,
      machineName,
    };
  }
  const provider = input.activeModel?.provider?.trim() ?? "";
  if (!provider) return null;
  const vendor = accountVendorOfProvider(provider);
  if (!vendor) return null;
  if (configuredProviderKeySet(input.configuredProviders).has(provider)) return null;
  const accountsMap = machine.capabilities?.accounts;
  if (!accountsMap) return null;
  const slot = accountsMap[vendor];
  if (slot && slot.accounts.length > 0) return null;
  const modelLabel = input.activeModel?.label?.trim() || input.activeModel?.modelId?.trim() || null;
  return {
    kind: "missing-account",
    machineId: machine.id,
    machineName,
    vendor,
    vendorName: ACCOUNT_VENDOR_NAMES[vendor] ?? vendor,
    provider,
    modelLabel,
  };
}

export function runnerSwitchWarningMessage(
  warning: RunnerSwitchWarning,
  scope: "default" | "project",
): string {
  if (warning.kind === "offline") {
    return scope === "default"
      ? t("runnerPrecheck.defaultOffline", { name: warning.machineName })
      : t("runnerPrecheck.projectOffline", { name: warning.machineName });
  }
  return scope === "default"
    ? t("runnerPrecheck.defaultMissingAccount", { name: warning.machineName, vendor: warning.vendorName })
    : t("runnerPrecheck.projectMissingAccount", { name: warning.machineName, vendor: warning.vendorName });
}

export function runnerSwitchWarningAction(
  warning: RunnerSwitchWarning,
  openSettingsFn: (section: SettingsSectionId) => void,
): { label: string; testID: string; onPress: () => void } {
  if (warning.kind === "offline") {
    return {
      label: t("runnerPrecheck.openDevices"),
      testID: "runner-precheck-open-devices",
      onPress: () => openSettingsFn("machines"),
    };
  }
  return {
    label: t("runnerPrecheck.openAccounts"),
    testID: "runner-precheck-open-accounts",
    onPress: () => openSettingsFn("models"),
  };
}

export function runnerSwitchToast(
  warning: RunnerSwitchWarning,
  scope: "default" | "project",
  openSettingsFn: (section: SettingsSectionId) => void,
): { message: string; options: ShowToastOptions } {
  return {
    message: runnerSwitchWarningMessage(warning, scope),
    options: {
      tone: "warn",
      action: runnerSwitchWarningAction(warning, openSettingsFn),
    },
  };
}
