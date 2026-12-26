import { mount, signal, Text, View } from "nsh";
import type { CairnBootstrap } from "../src/api/types";
import {
  activeView,
  bootstrapData,
  chooseThinkingLevel,
  hostConfig,
  selectedModelChoice,
  selectedThinkingLevel,
} from "../src/store/app-store";

const status = signal("idle");

bootstrapData.set({
  teamId: "team-demo",
  user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "zh" },
  projects: [],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  coordinatorChief: {
    threadId: "c1",
    chief: {
      conversationId: "c1",
      conversationModel: {
        choice: { provider: "antigravity", modelId: "gemini-neon", thinkingLevel: "low" },
      },
    },
  },
  todos: [],
  machines: [],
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
        models: [
          {
            id: "gemini-neon",
            name: "Gemini Neon",
            thinkingLevels: ["low", "medium", "high"],
            thinkingDefault: "low",
          },
        ],
      },
    ],
  },
  providers: { providers: [] },
} as unknown as CairnBootstrap);

hostConfig.set({ id: "remote", name: "Test", url: "https://cairn.test", token: "tok-demo", source: "manual" });
activeView.set({ kind: "coordinator" });
selectedModelChoice.set({
  provider: "antigravity",
  modelId: "gemini-neon",
  label: "Gemini Neon",
  thinkingLevel: "low",
  serviceTier: null,
});
selectedThinkingLevel.set("low");

async function runBurst() {
  status.set("running");
  await Promise.all([
    chooseThinkingLevel("low"),
    chooseThinkingLevel("medium"),
    chooseThinkingLevel("high"),
  ]);
  status.set("done");
}

mount(() => (
  <View class="p-4 gap-2">
    <Text testID="burst-status">{status()}</Text>
    <Text testID="selected-effort">{selectedThinkingLevel() ?? "none"}</Text>
    <View testID="run-burst" onPress={() => void runBurst()}>
      <Text>burst</Text>
    </View>
  </View>
));
