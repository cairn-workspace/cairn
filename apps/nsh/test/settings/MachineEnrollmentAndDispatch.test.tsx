import { expect, type OpenOptions, test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const settle = (ms = 260) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("approves pending remote machine enrollment in MachineEnrollmentSheet, verifies online status in MachinesSection, and dispatches task via UI", async () => {
  setLocale("zh-CN");

  let pendingEnrollments: Array<{ enrollId: string; name: string; code: string; expiresAt: number }> = [
    {
      enrollId: "enr-remote-8938",
      name: "Build Runner Mini",
      code: "CAIRN-8938",
      expiresAt: Date.now() + 600_000,
    },
  ];
  const machines: Array<{ id: string; name: string; kind: string; online: boolean }> = [
    { id: "m-local", name: "MacBook Pro", kind: "local", online: true },
  ];
  const confirmedEnrollIds: string[] = [];
  const dispatchedMessages: Array<{ content: string }> = [];
  const messages: Array<{ id: string; role: string; content: string; createdAt: number }> = [];

  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": () => ({
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", locale: "zh" },
        projects: [{ id: "p1", name: "cairn", icon: "folder", color: null }],
        chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
        coordinatorChief: { threadId: "chief-1" },
        todos: [],
        machines: [...machines],
      },
    }),
    "GET *api/teams/team-demo/machine-enrollments": () => ({
      status: 200,
      body: { enrollments: [...pendingEnrollments] },
    }),
    "POST *api/machine/enroll/confirm": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as { enrollId?: string };
      const enrollId = String(body.enrollId ?? "");
      confirmedEnrollIds.push(enrollId);
      pendingEnrollments = pendingEnrollments.filter((entry) => entry.enrollId !== enrollId);
      if (!machines.some((m) => m.id === "m-remote-8938")) {
        machines.push({
          id: "m-remote-8938",
          name: "Build Runner Mini",
          kind: "remote",
          online: true,
        });
      }
      return { status: 200, body: { ok: true, machineId: "m-remote-8938" } };
    },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: { messages: [...messages] },
    }),
    "POST *conversations/chief-1/messages*": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as { content?: string };
      const content = String(body.content ?? "");
      dispatchedMessages.push({ content });
      const msg = {
        id: `user-${messages.length + 1}`,
        role: "user",
        content,
        createdAt: messages.length + 10,
      };
      messages.push(msg);
      return { status: 200, body: { thread: { id: "chief-1", projectId: null }, message: msg } };
    },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("machine-enrollment-sheet");
  await app.waitFor("machine-enrollment-code");
  expect(app.texts().join(" ")).toContain("Build Runner Mini");
  expect(app.texts().join(" ")).toContain("CAIRN-8938");
  await settle();
  await app.screenshot("dist/nsh-screenshots/01-enrollment-sheet-pending.png").catch(() => undefined);

  await app.press("machine-enrollment-approve-btn");
  await app.waitUntil(() => confirmedEnrollIds.includes("enr-remote-8938"));
  await app.waitUntil(() => !app.shows("machine-enrollment-approve-btn"));

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("inspect-m-remote-8938");
  await app.waitFor("machine-status-m-remote-8938");
  expect(app.texts().join(" ")).toContain("Build Runner Mini");
  await settle();
  await app.screenshot("dist/nsh-screenshots/02-machines-section-online.png").catch(() => undefined);

  await app.keyboard.press("Escape");
  await app.waitFor("composer-input");
  await app.type("composer-input", "请在 Build Runner Mini 上执行构建验证任务");
  await app.waitFor("composer-send-btn");
  await app.press("composer-send-btn");
  await app.waitUntil(() => dispatchedMessages.length === 1);
  expect(dispatchedMessages[0]?.content).toContain("Build Runner Mini");
  await settle();
  await app.screenshot("dist/nsh-screenshots/03-task-dispatched-after-enrollment.png").catch(() => undefined);
});

test("supports denying and dismissing pending machine enrollments from MachineEnrollmentSheet", async () => {
  setLocale("zh-CN");

  let pendingEnrollments: Array<{ enrollId: string; name: string; code: string; expiresAt: number }> = [
    {
      enrollId: "enr-deny-1",
      name: "Untrusted Laptop",
      code: "DENY-0001",
      expiresAt: Date.now() + 600_000,
    },
    {
      enrollId: "enr-later-2",
      name: "Deferred Runner",
      code: "LATER-0002",
      expiresAt: Date.now() + 600_000,
    },
  ];
  const rejectedIds: string[] = [];

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
          coordinatorChief: { threadId: "chief-1" },
          todos: [],
          machines: [],
        },
      },
      "GET *api/teams/team-demo/machine-enrollments": () => ({
        status: 200,
        body: { enrollments: [...pendingEnrollments] },
      }),
      "POST *api/teams/team-demo/machine-enrollments/*/reject": (req) => {
        const m = req.url.match(/machine-enrollments\/([^/]+)\/reject/);
        const enrollId = m?.[1] ?? "";
        rejectedIds.push(enrollId);
        pendingEnrollments = pendingEnrollments.filter((entry) => entry.enrollId !== enrollId);
        return { status: 204, body: "" };
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
    },
  });

  await app.waitFor("machine-enrollment-code");
  expect(app.texts().join(" ")).toContain("Untrusted Laptop");
  await app.press("machine-enrollment-deny-btn");
  await app.waitUntil(() => rejectedIds.includes("enr-deny-1"));

  await app.waitUntil(() => app.texts().join(" ").includes("Deferred Runner"));
  await app.press("machine-enrollment-later-btn");
  await app.waitUntil(() => !app.shows("machine-enrollment-approve-btn"));
  expect(rejectedIds).toEqual(["enr-deny-1"]);
});
