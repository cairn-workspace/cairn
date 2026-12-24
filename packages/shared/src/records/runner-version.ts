import semver from 'semver';
import { isHotStampRunnerVersion } from '../desktop-shell-release.js';
import { RUNNER_PROTOCOL_VERSION, runnerProtocolOf } from './runner-protocol.js';

export function runnerNeedsVersionUpdate(
  capabilities:
    | {
        runnerProtocolVersion?: number;
        runnerReleaseVersion?: string;
        runnerAutoUpdate?: { supported: boolean; state: string };
      }
    | null
    | undefined,
  targetVersion: string | null | undefined,
): boolean {
  if (capabilities == null) return false;
  if (runnerProtocolOf(capabilities) < RUNNER_PROTOCOL_VERSION) return true;
  if (targetVersion == null) return false;
  const parsedTarget = semver.valid(targetVersion);
  if (parsedTarget === null || parsedTarget === '0.0.0') return false;
  const current = capabilities.runnerReleaseVersion;
  if (current === undefined) {
    return (
      capabilities.runnerAutoUpdate?.supported === true &&
      capabilities.runnerAutoUpdate.state !== 'unsupported'
    );
  }
  const parsedCurrent = semver.valid(current);
  if (parsedCurrent === null || parsedCurrent === '0.0.0') {
    return (
      capabilities.runnerAutoUpdate?.supported === true &&
      capabilities.runnerAutoUpdate.state !== 'unsupported'
    );
  }
  if (isHotStampRunnerVersion(parsedCurrent) && !isHotStampRunnerVersion(parsedTarget)) {
    return true;
  }
  return semver.lt(parsedCurrent, parsedTarget);
}
