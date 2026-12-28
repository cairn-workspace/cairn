import { mount, setColorScheme, signal, Text, View } from "nsh";
import type { CairnBootstrap, CairnTodo } from "../src/api/types";
import { ModelPickerControl } from "../src/components/ModelPickerControl";
import { TaskLimitNotice } from "../src/components/TaskLimitNotice";
import { resolveTaskAccountState } from "../src/lib/task-account";
import { bootstrapData, connectionState } from "../src/store/app-store";

const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 86_400_000;

setColorScheme("light");
connectionState.set("connected");

const demoMachine = {
  id: "m1",
  name: "Mac mini",
  kind: "local",
  online: true,
  capabilities: {
    osPlatform: "darwin",
    computerName: "Mac mini",
    accounts: {
      antigravity: {
        activeAccountId: "a1",
        canSignIn: true,
        accounts: [
          {
            id: "a1",
            label: "Pro Primary",
            identity: "pro1@example.com",
            state: "limited",
            limitedUntil: NOW + 3 * HOUR,
          },
          {
            id: "a2",
            label: "Pro Spare A",
            identity: "pro2@example.com",
            state: "signed-in",
            usage: {
              updatedAt: NOW,
              windows: [
                { id: "gemini-5h", name: "gemini-5h", usedPercent: 18, durationMs: 5 * HOUR, resetsAt: new Date(NOW + HOUR).toISOString() },
                { id: "gemini-weekly", name: "gemini-weekly", usedPercent: 36, durationMs: 7 * DAY, resetsAt: new Date(NOW + 3 * DAY).toISOString() },
                { id: "3p-weekly", name: "3p-weekly", usedPercent: 90, durationMs: 7 * DAY, resetsAt: new Date(NOW + 3 * DAY).toISOString() },
              ],
            },
          },
          {
            id: "a3",
            label: "Pro Spare B",
            identity: "pro3@example.com",
            state: "signed-in",
            usage: {
              updatedAt: NOW,
              windows: [
                { id: "gemini-5h", name: "gemini-5h", usedPercent: 5, durationMs: 5 * HOUR, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
                { id: "gemini-weekly", name: "gemini-weekly", usedPercent: 12, durationMs: 7 * DAY, resetsAt: new Date(NOW + 5 * DAY).toISOString() },
              ],
            },
          },
        ],
      },
    },
  },
};

const demoTodo = {
  id: "todo-1",
  title: "Verify slim limit bar",
  phase: "running",
  oarSessionId: "sess-1",
  execution: { runtime: "antigravity", machineId: "m1" },
  quotaWait: { kind: "quota", providerId: "antigravity", probeAt: NOW + 3 * HOUR },
} as unknown as CairnTodo;

bootstrapData.set({
  teamId: "team-demo",
  user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "zh" },
  projects: [{ id: "p1", name: "cairn" }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [demoTodo],
  machines: [demoMachine],
  topModels: { models: [], updatedAt: 100 },
  routingSettings: { rules: [], ruleIssues: [] },
  modelSources: {
    sources: [
      {
        runtime: "antigravity",
        provider: "antigravity",
        providerLabel: "Antigravity",
        installed: true,
        runnable: true,
        hostname: "Mac mini",
        machineId: "m1",
        models: [
          {
            id: "gemini-pro-orchestrator-neon",
            name: "Gemini Pro Neon",
            thinkingLevels: ["low", "medium", "high"],
            thinkingDefault: "medium",
          },
          {
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            thinkingLevels: ["low", "medium", "high"],
            thinkingDefault: "high",
          },
        ],
      },
    ],
  },
  providers: { providers: [] },
} as unknown as CairnBootstrap);

const multiSpareState = resolveTaskAccountState({
  session: { id: "sess-1", runtime: "antigravity", machineId: "m1", status: "rate_limited", account: { vendor: "antigravity", accountId: "a1" } } as never,
  todo: demoTodo,
  machines: [demoMachine as never],
  serverHost: null,
  records: [],
});

const singleSpareState = {
  ...multiSpareState,
  otherAccounts: multiSpareState.otherAccounts.slice(0, 1),
};

const pickerOpen = signal(true);

mount(() => (
  <View class="w-[1280px] h-[820px] flex-col gap-6 bg-background p-8">
    <View class="w-[760px] flex-col gap-2">
      <Text class="text-[12px] font-medium text-muted-foreground">Main Worker View (2+ spares: MenuButton)</Text>
      <TaskLimitNotice todo={() => demoTodo} state={() => multiSpareState} />
    </View>
    <View class="w-[440px] flex-col gap-2">
      <Text class="text-[12px] font-medium text-muted-foreground">Right-Side Worker Drawer (1 spare: 1-click)</Text>
      <TaskLimitNotice todo={() => demoTodo} state={() => singleSpareState} />
    </View>
    <View class="flex-1 items-end justify-end pb-4 pr-16">
      <ModelPickerControl
        open={pickerOpen()}
        onOpenChange={(next) => pickerOpen.set(next)}
        selectedProvider="antigravity"
        selectedModelId="gemini-pro-orchestrator-neon"
        selectedLabel="Gemini Pro Neon"
        selectedEffort="high"
        thinkingLevels={["low", "medium", "high"]}
        thinkingDefault="medium"
        onChooseModel={() => {}}
        onChooseEffort={() => {}}
      />
    </View>
  </View>
));
