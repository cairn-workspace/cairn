import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

function startWithCreateProjectMessages(msgs: Array<Record<string, unknown>>) {
  return open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: { messages: msgs },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/teams/team-demo/project-create-requests*": {
        status: 200,
        body: {
          card: {
            kind: "create_project",
            requestId: "projreq-1",
            status: "created",
            proposedName: "Meeting Notes",
            askedFor: ["m-user"],
            created: { projectId: "proj-new", projectName: "Team Notes" },
            settledAt: 1700000000000,
          },
        },
      },
    },
  });
}

test("waiting create_project card renders editable name, code source field, and actions", async () => {
  const app = await startWithCreateProjectMessages([
    { id: "m-user", role: "user", content: "帮我建一个放会议纪要的项目", createdAt: 1 },
    {
      id: "m-req-1",
      role: "assistant",
      content: {
        kind: "create_project",
        requestId: "projreq-1",
        status: "waiting",
        proposedName: "Meeting Notes",
        description: "Collect weekly meeting notes and action items.",
        askedFor: ["m-user"],
      },
      createdAt: 2,
    },
  ]);

  await app.waitFor("create-project-card-projreq-1");
  await app.waitFor("create-project-name");
  await app.waitFor("create-project-approve");
  await app.waitFor("create-project-decline");
  await new Promise((r) => setTimeout(r, 400));
  await maybeShoot(app, "pr-7343-create-project-card-waiting");
});

test("settled create_project cards render created and terminal declined receipts", async () => {
  const app = await startWithCreateProjectMessages([
    {
      id: "m-req-2",
      role: "assistant",
      content: {
        kind: "create_project",
        requestId: "projreq-2",
        status: "created",
        proposedName: "Meeting Notes",
        description: "Weekly notes",
        askedFor: [],
        created: {
          projectId: "proj-2",
          projectName: "Team Notes",
          linked: { repoKind: "github", label: "org/team-notes" },
        },
        settledAt: 1700000000000,
      },
      createdAt: 3,
    },
    {
      id: "m-req-3",
      role: "assistant",
      content: {
        kind: "create_project",
        requestId: "projreq-3",
        status: "declined",
        proposedName: "Scratchpad",
        askedFor: [],
        settledAt: 1700000000001,
      },
      createdAt: 4,
    },
  ]);

  await app.waitFor("create-project-receipt-projreq-2");
  await app.waitFor("create-project-receipt-projreq-3");
  const texts = app.texts().join("\n");
  expect(texts).toContain("Team Notes");
  expect(texts).toContain("Scratchpad");
  expect(texts).not.toContain("现在创建");
  await new Promise((r) => setTimeout(r, 400));
  await maybeShoot(app, "pr-7343-create-project-card-receipt");
});
