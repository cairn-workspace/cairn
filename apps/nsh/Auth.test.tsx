import { expect, open, test, type StubRequest } from "nsh/test";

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

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {},
    network: {
      "POST *api/auth/password": (req) => {
        passwordReqs.push(req);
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
  await app.press("pairing-password-submit-btn");

  await app.waitFor("machine-enrollment-sheet");
  expect(passwordReqs.length).toBe(1);
  expect(JSON.parse(passwordReqs[0].body ?? "")).toEqual({
    password: "correct-horse-battery-staple",
    deviceName: "Cairn macOS",
  });
  expect(app.shows("build-mac-mini.local")).toBe(true);
  expect(app.shows("ABCD-EFGH")).toBe(true);

  await app.press("machine-enrollment-approve-btn");
  await app.waitFor("Executor machine authorized");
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

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      "cairn.host.v1": JSON.stringify({ url: "https://cairn.test", token: "cairn_dev_existing", name: "test" }),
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
  await app.waitFor("Executor machine request denied");
  expect(rejectReqs.length).toBe(1);
  expect(rejectReqs[0].headers.authorization).toBe("Bearer cairn_dev_existing");
});

test("wrong owner password surfaces server error and stays on sign-in screen", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {},
    network: {
      "POST *api/auth/password": { status: 401, body: { error: "wrong password", code: "wrong-password" } },
    },
  });

  await app.waitFor("pairing-view");
  await app.type("pairing-url-input", "https://cairn.test");
  await app.type("pairing-password-input", "bad-secret");
  await app.press("pairing-password-submit-btn");
  await app.waitFor("Sign-in failed HTTP 401: wrong password");
  expect(app.shows("pairing-view")).toBe(true);
});

test("sign out still clears local credentials when server revoke fails", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      "cairn.host.v1": JSON.stringify({ url: "https://cairn.test", token: "cairn_dev_stale", name: "test" }),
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
