import { expect, test } from "nsh/test";
import type { CairnMachine } from "../src/api/types";
import { resolveLocalMachineId } from "../src/lib/local-machine-id";

const machines: CairnMachine[] = [
  { id: "m-mini", name: "Mac mini", hostname: "Ians-Mac-mini.local", online: true },
  { id: "m-studio", name: "Studio Mac", hostname: "studio.local", online: true },
  { id: "m-linux", name: "Build Box", capabilities: { hostname: "build-box-01" }, online: true },
];

test("prefers ~/.cairn/machine.json machineId when present in the server machine list", async () => {
  const id = await resolveLocalMachineId({
    machines,
    homeDir: "/Users/ian",
    serverSelfId: "m-studio",
    localHostname: "build-box-01",
    readText: async (path) =>
      path === "/Users/ian/.cairn/machine.json" ? JSON.stringify({ machineId: "m-mini" }) : null,
  });
  expect(id).toBe("m-mini");
});

test("falls back to serverSelfId when machine.json is missing or belongs to another server", async () => {
  const missing = await resolveLocalMachineId({
    machines,
    homeDir: "/Users/ian",
    serverSelfId: "m-studio",
    localHostname: "build-box-01",
    readText: async () => null,
  });
  expect(missing).toBe("m-studio");

  const foreign = await resolveLocalMachineId({
    machines,
    homeDir: "/Users/ian",
    serverSelfId: "m-studio",
    localHostname: "build-box-01",
    readText: async () => JSON.stringify({ machineId: "m-other-server" }),
  });
  expect(foreign).toBe("m-studio");
});

test("falls back to normalized hostname matching across remote servers", async () => {
  const macId = await resolveLocalMachineId({
    machines,
    homeDir: "/Users/ian",
    serverSelfId: null,
    localHostname: "IANS-MAC-MINI",
    readText: async () => "{broken json",
  });
  expect(macId).toBe("m-mini");

  const linuxId = await resolveLocalMachineId({
    machines,
    homeDir: "/Users/ian",
    serverSelfId: null,
    localHostname: "build-box-01.local",
    readText: async () => null,
  });
  expect(linuxId).toBe("m-linux");
});

test("returns null when no local identifier matches any machine", async () => {
  const id = await resolveLocalMachineId({
    machines,
    homeDir: "/Users/ian",
    serverSelfId: "m-ghost",
    localHostname: "unrelated-host",
    readText: async () => null,
  });
  expect(id).toBeNull();
});
