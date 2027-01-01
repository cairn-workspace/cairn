import { batch, effect, signal, Text, untracked, View } from "nsh";
import { seedAttachmentSourceCache } from "../../api/projects-and-conversations";
import type { CairnBootstrap, CairnMessage, HostConfig, OarStreamRecord } from "../../api/types";
import { t } from "../../i18n";
import {
  activeRightTabId,
  activeRun,
  bootstrapData,
  connectionState,
  coordinatorSessions,
  emptyTaskThread,
  hostConfig,
  liveStreamText,
  mediaViewer,
  messages,
  rightOpen,
  rightTabs,
  rightWidth,
  showWorkspace,
  sidebarLaidWidth,
  sidebarOpen,
  syncModelChoiceFromBootstrap,
  taskThreads,
} from "../../store/app-store";
import { evalReadOnly } from "../../lib/eval-readonly";
import { InlineErrorSlot } from "../../ui/feedback";
import { rightSlide } from "../../ui/panel-slide";
import { TRAFFIC_LIGHT_DOTS } from "../../ui/surface-tokens";
import { ConversationPane } from "../conversation/ConversationPane";
import { MediaViewer } from "../conversation/MessageAttachments";
import { foldedTaskSections, RightPanel, RightToolbar } from "./RightPanel";
import { Sidebar, TopActionsCapsule } from "./Sidebar";

export const EVAL_WINDOW = { side: 232, panel: 320, sideFrom: 960, panelFrom: 700 } as const;
export const evalCaseId = signal<string>("G01");

const EVAL_PREVIEW_HOST: HostConfig = {
  id: "eval-preview",
  name: "Eval Preview",
  url: "https://eval-preview.local",
  token: "",
  source: "manual",
};

interface EvalSessionAttachment {
  attachmentId: string;
  fileName: string;
  mimeType: string;
  url: string;
}

interface EvalSessionPayload {
  caseId: string;
  title: string;
  status: string;
  model: string;
  durationMs: number;
  threadId: string;
  bootstrap: CairnBootstrap | null;
  messages: CairnMessage[];
  attachments?: EvalSessionAttachment[];
  coordinatorSessions: OarStreamRecord[][];
  taskThreads: Record<string, { sessionId: string; records: OarStreamRecord[] }>;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  if (typeof globalThis.btoa === "function") return globalThis.btoa(binary);
  return Buffer.from(bytes).toString("base64");
}

const loadError = signal<string | null>(null);
const loading = signal<boolean>(true);
const activeMeta = signal<{ caseId: string; title: string; status: string; model: string } | null>(null);

function parseMessageContent(raw: unknown): unknown {
  let cur: unknown = raw;
  for (let i = 0; i < 2; i += 1) {
    if (typeof cur !== "string") break;
    const trimmed = cur.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
      try {
        cur = JSON.parse(trimmed);
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  return cur;
}

function normalizeMessages(raw: CairnMessage[] | undefined): CairnMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((m) => ({
    ...m,
    id: String(m.id),
    role: m.role,
    content: parseMessageContent(m.content),
    createdAt: typeof m.createdAt === "number" ? m.createdAt : Date.now(),
  }));
}

function hydrateSession(payload: EvalSessionPayload) {
  const boot: CairnBootstrap | null = payload.bootstrap ?? null;
  const msgs = normalizeMessages(payload.messages);
  const coordStreams = Array.isArray(payload.coordinatorSessions) ? payload.coordinatorSessions : [];
  const rawWorkers = payload.taskThreads ?? {};
  const hydratedWorkers: Record<string, ReturnType<typeof emptyTaskThread>> = {};
  const workerTabs: Array<{ id: string; kind: "task-thread"; title: string; todoId: string }> = [];

  for (const [todoId, entry] of Object.entries(rawWorkers)) {
    const todo = boot?.todos?.find((x) => x.id === todoId);
    hydratedWorkers[todoId] = {
      ...emptyTaskThread(todoId),
      sessionId: entry.sessionId,
      records: Array.isArray(entry.records) ? entry.records : [],
    };
    workerTabs.push({
      id: `tab-worker-${todoId}`,
      kind: "task-thread",
      title: todo?.title ?? todoId,
      todoId,
    });
  }

  batch(() => {
    hostConfig.set(EVAL_PREVIEW_HOST);
    evalReadOnly.set(true);
  connectionState.set("connected");
    mediaViewer.set(null);
    foldedTaskSections.set({});
    activeRun.set(null);
    liveStreamText.set("");
    if (boot) {
      bootstrapData.set(boot);
      showWorkspace(boot);
      syncModelChoiceFromBootstrap(boot, { kind: "coordinator" });
    }
    messages.set(msgs);
    coordinatorSessions.set(coordStreams);
    taskThreads.set(hydratedWorkers);
    rightTabs.set([
      { id: "tab-tasks", kind: "tasks", title: t("storePanels.tab.tasks") },
      ...workerTabs.slice(0, 3),
    ]);
    activeRightTabId.set("tab-tasks");
    activeMeta.set({
      caseId: payload.caseId,
      title: payload.title,
      status: payload.status,
      model: payload.model,
    });
    loadError.set(null);
    loading.set(false);
  });
}

async function fetchCase(caseId: string) {
  loading.set(true);
  loadError.set(null);
  try {
    const spec = `/eval-sessions/${encodeURIComponent(caseId)}.json?t=${Date.now()}`;
    let res: Response;
    try {
      res = await fetch(spec);
    } catch {
      // Node test runners reject relative URLs; browsers resolve them against the page.
      res = await fetch(new URL(spec, "https://cairn.test").toString());
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} loading ${caseId}.json`);
    const payload = (await res.json()) as EvalSessionPayload;
    if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
      await Promise.all(
        payload.attachments.map(async (att) => {
          try {
            const imgRes = await fetch(att.url);
            if (!imgRes.ok) return;
            const buf = await imgRes.arrayBuffer();
            const b64 = arrayBufferToBase64(buf);
            const mime = att.mimeType || imgRes.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
            seedAttachmentSourceCache(EVAL_PREVIEW_HOST, att.attachmentId, mime, `data:${mime};base64,${b64}`);
          } catch {}
        }),
      );
    }
    hydrateSession(payload);
  } catch (err) {
    batch(() => {
      loadError.set(err instanceof Error ? err.message : String(err));
      loading.set(false);
    });
  }
}

export function EvalSessionScene() {
  const width = signal(0);
  const height = signal(0);
  const withSide = () => width() >= EVAL_WINDOW.sideFrom;
  const withPanel = () => width() >= EVAL_WINDOW.panelFrom;

  evalReadOnly.set(true);
  connectionState.set("connected");
  foldedTaskSections.set({});
  sidebarLaidWidth.set(EVAL_WINDOW.side);
  rightWidth.set(EVAL_WINDOW.panel);
  rightSlide.follow();
  sidebarOpen.set(true);

  effect(() => {
    rightOpen.set(withPanel());
  });

  effect(() => {
    const cid = evalCaseId();
    untracked(() => {
      void fetchCase(cid);
    });
  });

  return (
    <View
      testID="eval-session-scene"
      accessibilityLabel="Cairn Native Eval Session Viewer"
      onLayout={(e) => {
        width.set(e.bounds.size.width);
        height.set(e.bounds.size.height);
      }}
      class="flex-1 flex-row overflow-hidden bg-background"
    >
      <If when={withSide()}>
        <View style={{ width: EVAL_WINDOW.side }}>
          <Sidebar />
        </View>
      </If>
      <View class="min-w-0 flex-1">
        <If when={loading() && !activeMeta()}>
          <View class="flex-1 items-center justify-center">
            <Text class="text-sm text-muted-foreground">{t("evalSession.loading", { caseId: evalCaseId() })}</Text>
          </View>
        </If>
        <View class="px-4 pt-4">
          <InlineErrorSlot testID="eval-session-error" message={loadError()} />
        </View>
        <If when={!loadError()}>
          <ConversationPane />
        </If>
      </View>
      <If when={withPanel()}>
        <View style={{ width: EVAL_WINDOW.panel }}>
          <RightPanel />
        </View>
      </If>
      <If when={withSide()}>
        <View class="absolute flex-row gap-2" style={{ left: 16, top: 20 }}>
          <Each of={TRAFFIC_LIGHT_DOTS}>
            {(color) => <View class="h-3 w-3 rounded-full" style={{ backgroundColor: color() }} />}
          </Each>
        </View>
        <View class="absolute inset-0" style={{ pointerEvents: "none" }}>
          <TopActionsCapsule windowButtons />
        </View>
      </If>
      <If when={withPanel()}>
        <View class="absolute inset-0" style={{ pointerEvents: "none" }}>
          <RightToolbar />
        </View>
      </If>
      <MediaViewer width={width()} height={height()} />
    </View>
  );
}
