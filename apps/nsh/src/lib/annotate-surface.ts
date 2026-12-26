export type AnnotationSurfaceStatus = "pending" | "ready" | "degraded";

export interface AnnotationSurfaceState {
  readonly generation: number;
  readonly pageLoaded: boolean;
  readonly status: AnnotationSurfaceStatus;
}

export type AnnotationSurfaceAction =
  | { readonly type: "reset" }
  | { readonly type: "page-load" }
  | { readonly type: "layer-ready"; readonly generation?: number }
  | { readonly type: "layer-failed"; readonly generation?: number }
  | { readonly type: "timeout"; readonly generation: number };

export const INITIAL_ANNOTATION_SURFACE: AnnotationSurfaceState = {
  generation: 1,
  pageLoaded: false,
  status: "pending",
};

export function reduceAnnotationSurface(state: AnnotationSurfaceState, action: AnnotationSurfaceAction): AnnotationSurfaceState {
  switch (action.type) {
    case "reset":
      return { generation: state.generation + 1, pageLoaded: false, status: "pending" };
    case "page-load":
      return state.pageLoaded ? state : { ...state, pageLoaded: true };
    case "layer-ready":
      if (action.generation !== undefined && action.generation !== state.generation) return state;
      if (state.status !== "pending") return state;
      return { ...state, status: "ready" };
    case "layer-failed":
      if (action.generation !== undefined && action.generation !== state.generation) return state;
      if (state.status === "degraded") return state;
      return { ...state, status: "degraded" };
    case "timeout":
      if (action.generation !== state.generation || !state.pageLoaded || state.status !== "pending") return state;
      return { ...state, status: "degraded" };
  }
}

export const isAnnotationSurfaceReady = (state: AnnotationSurfaceState): boolean => state.status === "ready";
