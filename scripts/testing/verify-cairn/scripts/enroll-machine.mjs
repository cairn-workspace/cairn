import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function enrollVerifyMachine(serverUrl, opts) {
  const startRes = await fetch(`${serverUrl}/api/machine/enroll/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: opts.name,
      ...(opts.teamId ? { teamId: opts.teamId } : {}),
    }),
  });
  const startText = await startRes.text();
  if (!startRes.ok) {
    throw new Error(`enroll/start status=${startRes.status} body=${startText.slice(0, 300)}`);
  }
  const { enrollId } = JSON.parse(startText);
  if (!enrollId) throw new Error(`enroll/start missing enrollId in ${startText}`);

  const confirmRes = await fetch(`${serverUrl}/api/machine/enroll/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enrollId }),
  });
  const confirmText = await confirmRes.text();
  if (!confirmRes.ok) {
    throw new Error(`enroll/confirm status=${confirmRes.status} body=${confirmText.slice(0, 300)}`);
  }
  const confirmed = JSON.parse(confirmText);
  const machine = confirmed?.machine;
  if (!machine?.machineId || !machine?.token) {
    throw new Error(`enroll/confirm missing machineId/token in ${confirmText.slice(0, 300)}`);
  }

  if (
    opts.cliVersion !== undefined ||
    opts.claudeCode !== undefined ||
    opts.capabilities !== undefined
  ) {
    const presenceRes = await fetch(`${serverUrl}/api/machine/presence`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${machine.token}`,
      },
      body: JSON.stringify({
        ...(opts.cliVersion !== undefined ? { cliVersion: opts.cliVersion } : {}),
        ...(opts.claudeCode !== undefined ? { claudeCode: opts.claudeCode } : {}),
        ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
      }),
    });
    if (!presenceRes.ok) {
      const presenceText = await presenceRes.text();
      throw new Error(
        `machine/presence status=${presenceRes.status} body=${presenceText.slice(0, 300)}`,
      );
    }
  }

  return {
    machineId: machine.machineId,
    token: machine.token,
    teamId: machine.teamId ?? opts.teamId,
    name: opts.name,
  };
}

export function writeDaemonMachineJson(daemonHome, { machineId, token, teamId, serverUrl }) {
  mkdirSync(daemonHome, { recursive: true });
  writeFileSync(
    join(daemonHome, 'machine.json'),
    `${JSON.stringify({ machineId, token, teamId, serverUrl }, null, 2)}\n`,
    { mode: 0o600 },
  );
}
