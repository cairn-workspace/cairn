import { mount, setColorScheme, signal, View } from "nsh";
import type { CairnBootstrap } from "../src/api/types";
import { ModelPickerControl } from "../src/features/conversation/ModelPickerControl";
import { bootstrapData, connectionState } from "../src/store/app-store";

setColorScheme("light");
connectionState.set("connected");
bootstrapData.set({
  teamId: "team-demo",
  user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "zh" },
  projects: [{ id: "p1", name: "cairn" }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [
    {
      id: "m1",
      name: "MacBook Pro",
      kind: "local",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        computerName: "MacBook Pro",
        accounts: {
          antigravity: {
            activeAccountId: "a1",
            accounts: [{ id: "a1", label: "Personal", identity: "u@example.com", state: "signed-in" }],
            canSignIn: true,
          },
        },
      },
    },
  ],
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
        hostname: "MacBook Pro",
        machineId: "m1",
        models: [
          {
            id: "gemini-neon",
            name: "Gemini Neon",
            thinkingLevels: ["low", "medium", "high"],
            thinkingDefault: "medium",
          },
          {
            id: "gemini-helium",
            name: "Gemini Helium",
            thinkingLevels: ["low", "medium", "high"],
            thinkingDefault: "high",
          },
        ],
      },
    ],
  },
  providers: { providers: [] },
} as unknown as CairnBootstrap);

const open = signal(true);

mount(() => (
  <View class="w-[1280px] h-[820px] items-center justify-center bg-background">
    <ModelPickerControl
      open={open()}
      onOpenChange={(next) => open.set(next)}
      selectedProvider="antigravity"
      selectedModelId="gemini-neon"
      selectedLabel="Gemini Neon"
      selectedEffort="high"
      thinkingLevels={["low", "medium", "high"]}
      thinkingDefault="medium"
      onChooseModel={() => {}}
      onChooseEffort={() => {}}
    />
  </View>
));
