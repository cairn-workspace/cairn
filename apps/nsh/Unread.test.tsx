import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const PROJECTS = [
  { id: "p-shop", name: "小店" },
  { id: "p-site", name: "官网" },
];

async function start(unread: string[]) {
  const read: string[] = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: PROJECTS, todos: [], machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }, { id: "talk-shop", projectId: "p-shop" }, { id: "talk-site", projectId: "p-site" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/teams/team-demo/notifications": { status: 200, body: { unreadThreadIds: unread } },
      "POST *api/teams/team-demo/notifications/*/read": (request) => {
        read.push(request.url.split("/").at(-2)!);
        return { status: 200, body: {} };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("project-open-p-shop");
  return { app, read };
}

test("a project with something new is marked until it is opened", async () => {
  const { app, read } = await start(["talk-shop"]);
  await app.waitFor("unread-p-shop");
  expect(app.shows("unread-p-site")).toBe(false);
  expect(app.shows("unread-coordinator")).toBe(false);
  await app.press("project-open-p-shop");
  await app.waitUntil(() => read.length > 0);
  expect(read).toEqual(["talk-shop"]);
  expect(app.shows("unread-p-shop")).toBe(false);
});

test("the conversation already on screen counts as read", async () => {
  const { app, read } = await start(["coord-1", "talk-site"]);
  await app.waitFor("unread-p-site");
  await app.waitUntil(() => read.includes("coord-1"));
  expect(app.shows("unread-coordinator")).toBe(false);
  expect(read).toEqual(["coord-1"]);
});
