import { open as openEntry } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

const HOST = {
  [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "test" }),
  [STORAGE_KEYS.ONBOARDING_DONE]: "1",
};

const DEFAULT_NETWORK = {
  "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
};

export const open: typeof openEntry = (entry, options) => {
  const custom = options?.network;
  const network =
    custom === undefined || (typeof custom === "object" && custom !== null)
      ? { ...DEFAULT_NETWORK, ...(custom ?? {}) }
      : custom;
  return openEntry(entry, {
    ...options,
    storage: { ...HOST, ...options?.storage },
    network,
  });
};
