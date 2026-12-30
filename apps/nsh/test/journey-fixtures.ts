import { openChinese as openEntry } from "./open-app";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

type OpenOptions = NonNullable<Parameters<typeof openEntry>[1]>;
type NetworkMap = Record<string, { status: number; body?: unknown; headers?: Record<string, string> }>;

export const DEFAULT_JOURNEY_HOST = {
  url: "https://cairn.test",
  token: "t",
  name: "test",
} as const;

export const DEFAULT_JOURNEY_BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [],
} as const;

export interface JourneyOptions extends Omit<OpenOptions, "storage" | "network"> {
  entry?: string;
  storage?: Record<string, string>;
  network?: NetworkMap;
  bootstrap?: Record<string, unknown>;
}

export interface UpgradeJourneyOptions extends JourneyOptions {
  currentVersion?: string;
  updatedMeta?: { version: string; notes: string };
}

function defaultNetwork(bootstrap?: Record<string, unknown>): NetworkMap {
  return {
    "GET *api/bootstrap": { status: 200, body: bootstrap ?? DEFAULT_JOURNEY_BOOTSTRAP },
    "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
  };
}

export function openAsFreshUser(options: JourneyOptions = {}) {
  const { entry = "../../App.tsx", storage, network, bootstrap: _bootstrap, ...rest } = options;
  return openEntry(entry, {
    platform: "macos",
    width: 1280,
    height: 820,
    ...rest,
    storage: { ...storage },
    ...(network ? { network } : {}),
  });
}

export function openAsSignedInUser(options: JourneyOptions = {}) {
  const { entry = "../../App.tsx", storage, network, bootstrap, ...rest } = options;
  return openEntry(entry, {
    platform: "macos",
    width: 1280,
    height: 820,
    ...rest,
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify(DEFAULT_JOURNEY_HOST),
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      ...storage,
    },
    network: {
      ...defaultNetwork(bootstrap),
      ...network,
    },
  });
}

export function openAsUpgradeFrom(previousVersion: string, options: UpgradeJourneyOptions = {}) {
  const { currentVersion, updatedMeta, storage, modules, ...rest } = options;
  const upgradeStorage: Record<string, string> = {
    [STORAGE_KEYS.APP_VERSION]: previousVersion,
    ...(updatedMeta ? { [STORAGE_KEYS.UPDATED_META]: JSON.stringify(updatedMeta) } : {}),
    ...storage,
  };
  const nextModules = currentVersion
    ? {
        ...modules,
        nsh: {
          appInfo: {
            id: "dev.cairn.nsh",
            name: "Cairn",
            version: currentVersion,
            build: 1,
            development: false,
          },
          ...(modules?.nsh && typeof modules.nsh === "object" ? modules.nsh : {}),
        },
      }
    : modules;
  return openAsSignedInUser({
    ...rest,
    storage: upgradeStorage,
    ...(nextModules ? { modules: nextModules } : {}),
  });
}
