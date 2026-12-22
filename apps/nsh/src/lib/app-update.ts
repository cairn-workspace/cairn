export type AppUpdatePhase = "idle" | "checking" | "downloading" | "ready" | "installing" | "failed";

export interface AppUpdateFound {
  version: string;
  notes?: string | null;
  canInstall: boolean;
}

export interface AppUpdateProgress {
  received: number;
  total?: number | null;
}

export interface AppUpdateApi {
  check(): Promise<AppUpdateFound | null>;
  download(onProgress: (progress: AppUpdateProgress) => void, signal: AbortSignal): Promise<void>;
  installAndRestart(): Promise<void>;
  installOnQuit(): Promise<void>;
}

export interface AppUpdateState {
  phase: AppUpdatePhase;
  version: string | null;
  notes: string | null;
  progress: number | null;
  error: string | null;
  quitArmed: boolean;
}

export const IDLE_APP_UPDATE: AppUpdateState = {
  phase: "idle",
  version: null,
  notes: null,
  progress: null,
  error: null,
  quitArmed: false,
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function createAppUpdateController(api: AppUpdateApi, publish: (state: AppUpdateState) => void) {
  let state = IDLE_APP_UPDATE;
  let busy = false;
  let download: AbortController | null = null;

  const set = (patch: Partial<AppUpdateState>) => {
    state = { ...state, ...patch };
    publish(state);
  };

  const clear = () =>
    set({ phase: "idle", version: null, notes: null, progress: null, error: null, quitArmed: false });

  async function check(): Promise<void> {
    if (busy) return;
    busy = true;
    set({ phase: "checking", error: null, progress: null, quitArmed: false });
    try {
      const found = await api.check();
      if (!found || !found.canInstall) {
        clear();
        return;
      }
      set({ phase: "downloading", version: found.version, notes: found.notes ?? null, progress: null });
      const controller = new AbortController();
      download = controller;
      try {
        await api.download(
          ({ received, total }) => set({ progress: total ? Math.min(1, received / total) : null }),
          controller.signal,
        );
      } catch (err) {
        if (isAbort(err)) {
          clear();
          return;
        }
        throw err;
      } finally {
        download = null;
      }
      set({ phase: "ready", progress: 1 });
    } catch (err) {
      set({ phase: "failed", error: errorText(err) });
    } finally {
      busy = false;
    }
  }

  async function relaunch(): Promise<void> {
    if (busy || state.phase !== "ready") return;
    busy = true;
    set({ phase: "installing" });
    try {
      await api.installAndRestart();
    } catch (err) {
      busy = false;
      set({ phase: "failed", error: errorText(err) });
    }
  }

  async function armQuit(): Promise<void> {
    if (busy || state.phase !== "ready") return;
    busy = true;
    try {
      await api.installOnQuit();
      set({ quitArmed: true });
    } catch (err) {
      set({ phase: "failed", error: errorText(err) });
    } finally {
      busy = false;
    }
  }

  function cancel(): void {
    download?.abort();
  }

  return { state: () => state, check, relaunch, armQuit, cancel };
}
