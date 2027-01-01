import type { MoveHostBootstrapTarget, MoveHostBootstrapTransport, MoveHostLitestreamStatus, MoveHostLocalBackup, MoveHostOptions, MoveHostRepointedRunner, MoveHostResult } from "../../api/auth-and-machines";

export interface CloudMigrationFormState {
  autoBootstrap: boolean;
  transport: MoveHostBootstrapTransport;
  sshTarget: string;
  loginUser: string;
  port: string;
  enrollTargetRunner: boolean;
  enrollLocalRunner: boolean;
  targetMachineId: string | null;
  targetRunnerName: string;
  compactLocalBackup: boolean;
  deleteLocalAfterVerified: boolean;
  litestreamBucket: string;
  litestreamPath: string;
  litestreamEndpoint: string;
  litestreamRegion: string;
}

export type CloudMigrationFormError = "missingTarget" | "invalidPort" | "invalidEndpoint";

export function defaultCloudMigrationFormState(): CloudMigrationFormState {
  return {
    autoBootstrap: false,
    transport: "tailscale",
    sshTarget: "",
    loginUser: "",
    port: "",
    enrollTargetRunner: true,
    enrollLocalRunner: true,
    targetMachineId: null,
    targetRunnerName: "",
    compactLocalBackup: false,
    deleteLocalAfterVerified: false,
    litestreamBucket: "",
    litestreamPath: "",
    litestreamEndpoint: "",
    litestreamRegion: "",
  };
}

export function resolveBootstrapTargetOrigin(rawUrl: string, sshTarget: string): string {
  const trimmedUrl = rawUrl.trim().replace(/\/+$/, "");
  if (trimmedUrl.length > 0) {
    if (/^https?:\/\//i.test(trimmedUrl)) return trimmedUrl;
    return `https://${trimmedUrl}`;
  }
  const cleanHost = sshTarget.trim().replace(/^[^@]+@/, "");
  return `http://${cleanHost}:8787`;
}

export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function buildMoveHostOptions(
  form: CloudMigrationFormState,
): { ok: true; options: MoveHostOptions } | { ok: false; errorKey: CloudMigrationFormError } {
  const options: MoveHostOptions = {
    enrollLocalRunner: form.enrollLocalRunner,
    enrollTargetRunner: form.enrollTargetRunner,
    repointOtherRunners: true,
  };
  if (form.targetMachineId) options.targetMachineId = form.targetMachineId;
  const runnerName = form.targetRunnerName.trim();
  if (runnerName) options.targetRunnerName = runnerName;
  if (form.autoBootstrap) {
    const target = form.sshTarget.trim();
    if (!target) return { ok: false, errorKey: "missingTarget" };
    const bootstrapTarget: MoveHostBootstrapTarget = {
      transport: form.transport,
      target,
    };
    const loginUser = form.loginUser.trim();
    if (loginUser) bootstrapTarget.loginUser = loginUser;
    const rawPort = form.port.trim();
    if (rawPort) {
      const parsedPort = Number(rawPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        return { ok: false, errorKey: "invalidPort" };
      }
      bootstrapTarget.port = parsedPort;
    }
    const bucket = form.litestreamBucket.trim();
    if (bucket) {
      const endpoint = form.litestreamEndpoint.trim();
      if (endpoint && !/^https?:\/\//i.test(endpoint)) {
        return { ok: false, errorKey: "invalidEndpoint" };
      }
      const path = form.litestreamPath.trim();
      const region = form.litestreamRegion.trim();
      bootstrapTarget.litestream = {
        bucket,
        ...(path ? { path } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(region ? { region } : {}),
      };
    }
    options.bootstrapTarget = bootstrapTarget;
  }
  if (form.deleteLocalAfterVerified) {
    options.compactLocalBackup = true;
    options.deleteLocalAfterVerified = true;
  } else if (form.compactLocalBackup) {
    options.compactLocalBackup = true;
  }
  return { ok: true, options };
}

export interface MigrationSummary {
  targetOrigin: string;
  bootstrapped: boolean;
  healthVerified: boolean;
  localBackup?: MoveHostLocalBackup;
  localDataDeleted: boolean;
  litestream?: MoveHostLitestreamStatus;
  targetRunnerBootstrapped?: boolean;
  targetRunnerError?: string;
  repointedRunners?: MoveHostRepointedRunner[];
}

export function toMigrationSummary(fallbackOrigin: string, result: MoveHostResult): MigrationSummary | null {
  if (
    !result.bootstrapped &&
    !result.localBackup &&
    !result.localDataDeleted &&
    !result.litestream &&
    result.targetRunnerBootstrapped === undefined &&
    !result.targetRunnerError &&
    !result.repointedRunners?.length
  ) {
    return null;
  }
  return {
    targetOrigin: result.targetOrigin ?? fallbackOrigin,
    bootstrapped: Boolean(result.bootstrapped),
    healthVerified: Boolean(result.healthVerified),
    ...(result.localBackup ? { localBackup: result.localBackup } : {}),
    localDataDeleted: Boolean(result.localDataDeleted),
    ...(result.litestream ? { litestream: result.litestream } : {}),
    ...(result.targetRunnerBootstrapped !== undefined ? { targetRunnerBootstrapped: result.targetRunnerBootstrapped } : {}),
    ...(result.targetRunnerError ? { targetRunnerError: result.targetRunnerError } : {}),
    ...(result.repointedRunners?.length ? { repointedRunners: result.repointedRunners } : {}),
  };
}
