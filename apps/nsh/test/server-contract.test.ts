import { expect, test } from "nsh/test";
import type { MachineRecord } from "../../../packages/shared/src/records/machine";
import type { MemoryRecord } from "../../../packages/shared/src/records/memory";
import type { ProjectRecord } from "../../../packages/shared/src/records/project";
import type { ProviderRecord } from "../../../packages/shared/src/records/provider";
import type { ScheduleRecord } from "../../../packages/shared/src/records/schedule";
import type { SkillRecord } from "../../../packages/shared/src/records/skill";
import type { TodoRecord } from "../../../packages/shared/src/records/todo";
import type { UserRecord } from "../../../packages/shared/src/records/user";
import type {
  CairnMachine,
  CairnMemory,
  CairnProject,
  CairnProvider,
  CairnSchedule,
  CairnSkill,
  CairnTodo,
  CairnUser,
} from "../src/api/types";
import { versionNumber } from "../src/lib/format";
import { groupSkillsBySource } from "../src/lib/settings-presenters";
import { open } from "./open-app";

type Misread<Server, Client> = {
  [K in keyof Server & keyof Client]: Server[K] extends Client[K] ? never : K;
}[keyof Server & keyof Client];
const reads = <Fields extends never>(...fields: Fields[]) => fields.length === 0;

test("what the server sends is what the client reads", () => {
  expect(reads<Misread<TodoRecord, CairnTodo>>()).toBe(true);
  expect(reads<Misread<ProjectRecord, CairnProject>>()).toBe(true);
  expect(reads<Misread<SkillRecord, CairnSkill>>()).toBe(true);
  expect(reads<Misread<MachineRecord, CairnMachine>>()).toBe(true);
  expect(reads<Misread<UserRecord, CairnUser>>()).toBe(true);
  expect(reads<Misread<ProviderRecord, CairnProvider>>()).toBe(true);
  expect(reads<Misread<MemoryRecord, CairnMemory>>()).toBe(true);
  expect(reads<Misread<ScheduleRecord, CairnSchedule>>()).toBe(true);
});

const github = { kind: "github" as const, repo: "acme/skills", updateAvailable: false, modified: false, localChangesUnknown: false };

test("skills are grouped by where they really came from", () => {
  const groups = groupSkillsBySource([
    { id: "a", name: "a", origin: "cairn" },
    { id: "b", name: "b", origin: "cairn", source: github },
    { id: "c", name: "c", origin: "local", sourceHarness: "claude" },
    { id: "d", name: "d", computerName: "MacBook Air" },
  ]);
  expect(groups.map((g) => [g.title, g.items.length])).toEqual([
    ["Cairn 技能", 1],
    ["GitHub 技能", 1],
    ["从电脑导入", 1],
    ["MacBook Air 上的技能", 1],
  ]);
});

test("a queued task opens with the text its request reads as", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-1",
          teams: [{ id: "team-1", name: "Cairn" }],
          user: { id: "u1", name: "Ada" },
          projects: [{ id: "p1", name: "小店" }],
          machines: [],
          chiefThreads: { "team-1": { __global__: "coord-1" } },
          todos: [
            {
              id: "t1",
              title: "登录页改用通行密钥",
              phase: "queued",
              section: "working",
              projectId: "p1",
              spec: "把登录页改成通行密钥，保留密码入口",
              request: { segments: [{ text: "把登录页改成通行密钥，保留密码入口", author: "owner", source: null }] },
              oarSessionId: null,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        },
      },
      "GET *api/*": { status: 200, body: {} },
    },
  });
  await app.press("text:登录页改用通行密钥");
  await app.waitFor("task-before-log-state");
  await app.waitFor("text:把登录页改成通行密钥，保留密码入口");
});

test("a tool's version reads as a number, whatever its command prints", () => {
  expect(["2.1.355 (Claude Code)", "codex-cli 0.166.0", "opencode v2.5.1", "grok 1.0.116 (d45bc0d81417)", "0.2.1-rc.5", null].map(versionNumber)).toEqual([
    "2.1.355",
    "0.166.0",
    "2.5.1",
    "1.0.116",
    "0.2.1-rc.5",
    "",
  ]);
});
