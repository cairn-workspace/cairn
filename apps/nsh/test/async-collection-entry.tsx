import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnBootstrap } from "../src/api/types";
import { OnboardingFlow } from "../src/features/shell/OnboardingFlow";
import {
  bootstrapData,
  connectionState,
  hostTrayState,
  openOnboarding,
} from "../src/store/app-store";
import { serverAccounts } from "../src/store/app-store/state";

openOnboarding();
bootstrapData.set(null);
connectionState.set("loading");
hostTrayState.set(null);
serverAccounts.set(null);

const EMPTY_BOOTSTRAP: CairnBootstrap = {
  teamId: "t-demo",
  user: { id: "u1", name: "Ian", locale: "zh-CN" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [],
};

const PROBING_BOOTSTRAP: CairnBootstrap = {
  teamId: "t-demo",
  user: { id: "u1", name: "Ian", locale: "zh-CN" },
  projects: [],
  todos: [],
  machines: [
    {
      id: "m-macbook",
      name: "MacBook Pro",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        arch: "arm64",
        accounts: {},
      },
    },
  ],
  chiefThreads: [],
};

const READY_BOOTSTRAP: CairnBootstrap = {
  teamId: "t-demo",
  user: { id: "u1", name: "Ian", locale: "zh-CN" },
  projects: [],
  todos: [],
  machines: [
    {
      id: "m-macbook",
      name: "MacBook Pro",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        arch: "arm64",
        accounts: {
          claude: {
            canSignIn: true,
            accounts: [],
            detected: { identity: "ian@cairn.example" },
          },
          codex: {
            canSignIn: true,
            accounts: [],
            detected: { identity: "ian@openai.example" },
          },
        },
      },
    },
  ],
  chiefThreads: [],
};

function AsyncCollectionEntry() {
  const mode = signal("loading");
  return (
    <View testID="async-entry" class="flex-1 bg-background">
      <OnboardingFlow />
      <View class="absolute left-3 bottom-3 flex-row gap-2 opacity-0">
        <Button
          testID="set-empty"
          onPress={() => {
            bootstrapData.set(EMPTY_BOOTSTRAP);
            serverAccounts.set(null);
            connectionState.set("connected");
            hostTrayState.set({
              runner: "off",
              keepAwake: "off",
              lidClosedAvailable: false,
              activeHostId: "this-computer",
              activeOrigin: null,
              machineId: null,
            });
            mode.set("empty");
          }}
        >
          <Text>empty</Text>
        </Button>
        <Button
          testID="set-empty-web"
          onPress={() => {
            bootstrapData.set(EMPTY_BOOTSTRAP);
            serverAccounts.set({
              codex: { canSignIn: true, accounts: [] },
              xai: { canSignIn: true, accounts: [] },
            });
            connectionState.set("connected");
            hostTrayState.set({
              runner: "off",
              keepAwake: "off",
              lidClosedAvailable: false,
              activeHostId: "this-computer",
              activeOrigin: null,
              machineId: null,
            });
            mode.set("empty-web");
          }}
        >
          <Text>empty-web</Text>
        </Button>
        <Button
          testID="set-probing"
          onPress={() => {
            bootstrapData.set(PROBING_BOOTSTRAP);
            serverAccounts.set(null);
            connectionState.set("connected");
            hostTrayState.set({
              runner: "on",
              keepAwake: "off",
              lidClosedAvailable: false,
              activeHostId: "this-computer",
              activeOrigin: null,
              machineId: "m-macbook",
            });
            mode.set("probing");
          }}
        >
          <Text>probing</Text>
        </Button>
        <Button
          testID="set-ready"
          onPress={() => {
            bootstrapData.set(READY_BOOTSTRAP);
            serverAccounts.set(null);
            connectionState.set("connected");
            hostTrayState.set({
              runner: "on",
              keepAwake: "off",
              lidClosedAvailable: false,
              activeHostId: "this-computer",
              activeOrigin: null,
              machineId: "m-macbook",
            });
            mode.set("ready");
          }}
        >
          <Text>ready</Text>
        </Button>
      </View>
      <Text testID="harness-mode" class="absolute right-1 bottom-1 opacity-0">
        {mode()}
      </Text>
    </View>
  );
}

mount(AsyncCollectionEntry);
