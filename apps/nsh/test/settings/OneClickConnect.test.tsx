import { expect, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { openChinese } from "../open-app";

const PEER = { id: "peer-1", name: "linux-dev-box", os: "linux", address: "100.64.0.2", readiness: "ready", enrolledMachineId: null as string | null };
const APPROVAL = "https://login.tailscale.com/a/approve-1";
const job = (status: string, extra: Record<string, unknown> = {}) => ({ id: "job-1", peerId: PEER.id, status, errorKind: null, consentUrl: null, ...extra });
const peers = (jobs: unknown[], enrolledMachineId: string | null = null) => ({
  status: 200,
  body: { state: "ready", peers: [{ ...PEER, enrolledMachineId }], jobs },
});

async function sheet() {
  const opened: string[] = [];
  let answer = peers([]);
  const tailnet = { "GET *api/remote/tailnet/peers": () => answer, "POST *api/remote/tailnet/jobs": { status: 201, body: job("installing") } };
  const app = await openChinese("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: SIGNED_IN,
    network: { ...tailnet, ...NETWORK, ...tailnet },
    modules: { nsh: { openUrl: async (url: string) => void opened.push(url) } },
  });
  await app.waitFor("text:Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("machines-add-btn");
  await app.press("machines-add-btn");
  await app.waitFor("tailnet-add-peer-1");
  return { app, opened, now: (next: ReturnType<typeof peers>) => { answer = next; } };
}

const row = (app: { texts: () => string[] }) => app.texts().join(" ");

test("one-click connect shows its progress in the row until the computer is connected", async () => {
  const { app, opened, now } = await sheet();
  await app.press("tailnet-add-peer-1");
  await app.waitFor("text:linux · 100.64.0.2 · 接入中");

  now(peers([job("enrolling", { errorKind: "check-mode", consentUrl: APPROVAL })]));
  await app.waitFor("tailnet-consent-peer-1");
  expect(row(app)).toContain("等你在浏览器里批准");
  expect(opened).toEqual([APPROVAL]);

  now(peers([job("starting")]));
  await app.waitFor("text:linux · 100.64.0.2 · 接入中");
  expect(opened).toEqual([APPROVAL]);

  now(peers([job("online")], "m-new"));
  await app.waitFor("text:linux · 100.64.0.2 · 已接入");
  expect(app.shows("tailnet-add-peer-1")).toBe(false);
});

test("a failed connect says why in the row and can be started again", async () => {
  const { app, now } = await sheet();
  await app.press("tailnet-add-peer-1");
  await app.waitFor("text:linux · 100.64.0.2 · 接入中");
  now(peers([job("failed", { errorKind: "check-mode" })]));
  await app.waitFor("tailnet-failure-peer-1");
  expect(row(app)).toContain("没有收到浏览器里的批准。");
  expect(row(app)).toContain("重试");
  await app.press("tailnet-add-peer-1");
  await app.waitFor("text:linux · 100.64.0.2 · 接入中");
  expect(app.shows("tailnet-failure-peer-1")).toBe(false);
});
