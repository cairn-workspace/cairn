import { platform } from "nsh";
import { LocalHost, type LocalHostAddress } from "cairn/native";
import { HOME_IN_USE } from "../../../../packages/shared/src/protocol/local-host";
import type { HostConfig } from "./types";

const NAME = platform.os === "macos" ? "这台 Mac" : "这台电脑";
export const ON_THIS_COMPUTER = platform.os === "macos" ? "这台 Mac 上" : "这台电脑上";

const START_FAILED = `${ON_THIS_COMPUTER}的 Cairn 没能启动`;

interface BootState {
  origin: string | null;
  serverRunning: boolean;
  lastBootError: { message: string } | null;
}

export const canUseThisComputer = (): boolean => LocalHost.available();

export const savedThisComputer: HostConfig = {
  id: "this-computer",
  name: NAME,
  url: "",
  token: "this-computer",
  source: "this-computer",
};

function startError(message: string | undefined): Error {
  if (message === HOME_IN_USE) return new Error(`请先退出另一个 Cairn（它正在用${ON_THIS_COMPUTER}的数据）`);
  return new Error(message ? `${START_FAILED}：${message}` : START_FAILED);
}

async function askLocalHost(address: LocalHostAddress, method: "GET" | "POST", path: string): Promise<BootState> {
  const res = await fetch(`${address.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${address.token}`, Accept: "application/json" },
  }).catch(() => {
    throw startError(undefined);
  });
  const body = (await res.json().catch(() => null)) as (BootState & { error?: string }) | null;
  if (!res.ok || !body) throw startError(body?.error);
  return body;
}

export async function startThisComputer(): Promise<HostConfig> {
  const address = await LocalHost.start().catch((err: unknown) => {
    throw startError(err instanceof Error ? err.message : undefined);
  });
  const found = await askLocalHost(address, "GET", "/host/boot");
  const boot = found.serverRunning ? found : await askLocalHost(address, "POST", "/host/boot/retry");
  if (!boot.serverRunning || !boot.origin) throw startError(boot.lastBootError?.message);
  return { ...savedThisComputer, url: boot.origin };
}

export const stopThisComputer = (): Promise<void> => LocalHost.stop();
