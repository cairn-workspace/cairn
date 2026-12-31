import { expect, test, type StubRequest } from "nsh/test";
import { openChinese as open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

test("fresh client signs in with owner password, approves a pending machine enrollment, and signs out revoking the device token", async () => {
  const passwordReqs: StubRequest[] = [];
  const confirmReqs: StubRequest[] = [];
  const signoutReqs: StubRequest[] = [];
  let enrollments = [
    {
      enrollId: "enr-1",
      name: "build-mac-mini.local",
      code: "ABCD-EFGH",
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() + 299_000,
    },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {},
    modules: { os: { homedir: () => "/nobody" } },
    network: {
      "POST *api/auth/password": (req) => {
        passwordReqs.push(req);
        if (req.headers["x-cairn-browser-auth"] !== "1") return { status: 403, body: "" };
        return { status: 201, body: { token: "cairn_dev_fresh", deviceId: "dev-fresh" } };
      },
      "GET *api/bootstrap": (req) => {
        if (req.headers.authorization !== "Bearer cairn_dev_fresh") {
          return { status: 401, body: { error: "Unauthorized" } };
        }
        return { status: 200, body: BOOTSTRAP };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": () => ({
        status: 200,
        body: { enrollments },
      }),
      "POST *api/machine/enroll/confirm": (req) => {
        confirmReqs.push(req);
        enrollments = [];
        return { status: 200, body: { machine: { id: "m-new", name: "build-mac-mini.local" } } };
      },
      "POST *api/auth/signout*": (req) => {
        signoutReqs.push(req);
        return { status: 204, body: "" };
      },
    },
  });

  await app.waitFor("pairing-view");
  await app.press("pairing-mode-password");
  await app.type("pairing-url-input", "https://cairn.test");
  await app.type("pairing-password-input", "correct-horse-battery-staple");
  await app.press("pairing-confirm");

  await app.waitFor("machine-enrollment-sheet");
  expect(passwordReqs.length).toBe(1);
  expect(JSON.parse(passwordReqs[0].body ?? "")).toEqual({
    password: "correct-horse-battery-staple",
    deviceName: "Cairn macOS",
  });
  expect(app.shows("build-mac-mini.local")).toBe(true);
  expect(app.shows("ABCD-EFGH")).toBe(true);

  await app.press("machine-enrollment-approve-btn");
  await app.waitFor("已允许加入");
  expect(confirmReqs.length).toBe(1);
  expect(confirmReqs[0].headers.authorization).toBe("Bearer cairn_dev_fresh");
  expect(JSON.parse(confirmReqs[0].body ?? "")).toEqual({ enrollId: "enr-1" });

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  await app.waitFor("sign-out-host-btn");
  await app.press("sign-out-host-btn");
  await app.waitFor("pairing-view");
  expect(signoutReqs.length).toBe(1);
  expect(signoutReqs[0].url).toContain("revokeDevice=1");
  expect(signoutReqs[0].headers.authorization).toBe("Bearer cairn_dev_fresh");
  expect(signoutReqs[0].headers["x-cairn-browser-auth"]).toBe("1");
});

test("denying a pending machine enrollment calls reject endpoint and dismisses the sheet", async () => {
  const rejectReqs: StubRequest[] = [];
  let enrollments = [
    {
      enrollId: "enr-deny",
      name: "unknown-laptop.local",
      code: "WXYZ-1234",
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() + 299_000,
    },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "cairn_dev_existing", name: "test" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": () => ({
        status: 200,
        body: { enrollments },
      }),
      "POST *api/teams/team-demo/machine-enrollments/enr-deny/reject": (req) => {
        rejectReqs.push(req);
        enrollments = [];
        return { status: 204, body: "" };
      },
    },
  });

  await app.waitFor("machine-enrollment-sheet");
  expect(app.shows("WXYZ-1234")).toBe(true);
  await app.press("machine-enrollment-deny-btn");
  await app.waitFor("已拒绝加入");
  expect(rejectReqs.length).toBe(1);
  expect(rejectReqs[0].headers.authorization).toBe("Bearer cairn_dev_existing");
});

test("wrong owner password surfaces server error and stays on sign-in screen", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {},
    modules: { os: { homedir: () => "/nobody" } },
    network: {
      "POST *api/auth/password": { status: 401, body: { error: "wrong password", code: "wrong-password" } },
    },
  });

  await app.waitFor("pairing-view");
  await app.type("pairing-url-input", "https://cairn.test");
  await app.type("pairing-password-input", "bad-secret");
  await app.press("pairing-confirm");
  await app.waitFor("密码不对，请重新输入。");
  expect(app.count("text:密码不对，请重新输入。")).toBe(1);
  expect(app.shows("pairing-view")).toBe(true);
});

test("sign out still clears local credentials when server revoke fails", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "cairn_dev_stale", name: "test" }),
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "POST *api/auth/signout*": { status: 500, body: { error: "server down" } },
    },
  });

  await app.waitFor("Coordinator");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  await app.waitFor("sign-out-host-btn");
  await app.press("sign-out-host-btn");
  await app.waitFor("pairing-view");
  expect(app.shows("pairing-view")).toBe(true);
});

const signedIn = {
  [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "cairn_dev_ok", name: "test" }),
  [STORAGE_KEYS.ONBOARDING_DONE]: "1",
};

test("the sign-in page keeps its height in every way to sign in, and Enter goes to the field that is still empty", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1106,
    height: 728,
    storage: {},
    modules: { os: { homedir: () => "/nobody" } },
    network: { "POST *api/remote/pair": { status: 401, body: { error: "pairing code is invalid or expired" } } },
  });
  await app.waitFor("pairing-view");
  const top = () => app.layout("pairing-url-input")!.y;
  const before = top();
  await app.press("pairing-mode-token");
  expect(top()).toBe(before);
  expect(app.count("pairing-device-input")).toBe(0);
  await app.press("pairing-mode-code");
  expect(top()).toBe(before);
  await app.type("pairing-url-input", "cairn.test");
  await app.keyboard.press("enter");
  expect(app.requests().length).toBe(0);
  await app.type("pairing-code-input", "ABCD-1234");
  await app.keyboard.press("enter");
  await app.waitFor("text:配对码不对或已过期，请在服务器上重新生成。");
  expect(app.requests().at(-1)?.url).toBe("https://cairn.test/api/remote/pair");
  expect(top()).toBe(before);
});

test("an address nobody answers at is named, and a token is checked before it replaces the current server", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: signedIn,
    network: {
      "GET https://cairn.test/api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET https://other.test/api/bootstrap": { status: 401, body: { error: "Unauthorized" } },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("Coordinator");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-machines");
  await app.press("switch-server-btn");
  await app.press("pairing-mode-token");
  await app.type("pairing-url-input", "other.test");
  await app.type("pairing-token-input", "old");
  await app.press("pairing-confirm");
  await app.waitFor("text:这个设备令牌已失效，请换一个或用密码登录。");
  expect(app.storage()[STORAGE_KEYS.HOST]).toContain("https://cairn.test");
});
