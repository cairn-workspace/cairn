import type { MachineAccountsCapabilities } from '@cairn/shared';

function signedIn(machine: string, vendor: string, label: string, plan?: string) {
  const id = `acct-${machine}-${vendor}`;
  return {
    activeAccountId: id,
    accounts: [
      {
        id,
        label,
        identity: label,
        state: 'signed-in' as const,
        paused: false,
        ...(plan === undefined ? {} : { plan }),
      },
    ],
  };
}

export function signedInRunnerAccounts(machine: string): MachineAccountsCapabilities {
  return {
    claude: signedIn(machine, 'claude', 'owner@example.com', 'Pro'),
    codex: signedIn(machine, 'codex', 'owner@example.com', 'plus'),
    devin: signedIn(machine, 'devin', 'owner@example.com'),
    opencode: signedIn(machine, 'opencode', 'owner@example.com'),
    antigravity: signedIn(machine, 'antigravity', 'owner@example.com', 'Google AI Pro'),
    codebuddy: signedIn(machine, 'codebuddy', 'owner'),
  };
}
