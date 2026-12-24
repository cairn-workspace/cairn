import { open as openEntry } from "nsh/test";

const HOST = {
  "cairn.host.v1": JSON.stringify({ url: "https://cairn.test", token: "t", name: "test" }),
  "cairn.nsh.onboarding.done": "1",
};

export const open: typeof openEntry = (entry, options) =>
  openEntry(entry, { ...options, storage: { ...HOST, ...options?.storage } });
