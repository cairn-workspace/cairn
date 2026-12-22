import { open as openEntry } from "nsh/test";

const HOST = { "cairn.host.v1": JSON.stringify({ url: "https://cairn.test", token: "t", name: "test" }) };

export const open: typeof openEntry = (entry, options) =>
  openEntry(entry, { ...options, storage: { ...HOST, ...options?.storage } });
