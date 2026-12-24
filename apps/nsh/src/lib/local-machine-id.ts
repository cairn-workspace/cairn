import type { CairnMachine } from "../api/types";

export interface ResolveLocalMachineIdInput {
  readonly machines: readonly CairnMachine[];
  readonly homeDir?: string | null;
  readonly localHostname?: string | null;
  readonly serverSelfId?: string | null;
  readonly readText?: (path: string) => Promise<string | null>;
}

function normalizeHost(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\.local\.?$/, "");
}

function hasMachine(machines: readonly CairnMachine[], id: string | null | undefined): id is string {
  return Boolean(id) && machines.some((m) => m.id === id);
}

export async function resolveLocalMachineId(
  input: ResolveLocalMachineIdInput,
): Promise<string | null> {
  const { machines, homeDir, localHostname, serverSelfId, readText } = input;
  if (machines.length === 0) return null;

  if (homeDir && readText) {
    const cleanHome = homeDir.replace(/\/+$/, "");
    const raw = await readText(`${cleanHome}/.cairn/machine.json`).catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { machineId?: unknown };
        if (typeof parsed.machineId === "string" && hasMachine(machines, parsed.machineId)) {
          return parsed.machineId;
        }
      } catch {}
    }
  }

  if (hasMachine(machines, serverSelfId)) {
    return serverSelfId;
  }

  const targetHost = normalizeHost(localHostname);
  if (targetHost) {
    const matched = machines.find((m) => {
      const candidates = [m.hostname, m.capabilities?.hostname];
      return candidates.some((c) => normalizeHost(c) === targetHost);
    });
    if (matched) return matched.id;
  }

  return null;
}
