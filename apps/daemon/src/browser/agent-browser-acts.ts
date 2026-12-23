export type AgentBrowserActKind =
  | 'observe'
  | 'click'
  | 'scroll'
  | 'text'
  | 'key'
  | 'navigate'
  | 'idle';

export interface AgentBrowserAct {
  act: AgentBrowserActKind;
  x?: number;
  y?: number;
}

const ACT_OF_ACTION: Readonly<Record<string, AgentBrowserActKind>> = {
  click: 'click',
  dblclick: 'click',
  check: 'click',
  uncheck: 'click',
  select: 'click',
  fill: 'text',
  type: 'text',
  submit_secret: 'text',
  press: 'key',
  scrollintoview: 'scroll',
};

export function actOfAction(kind: string): AgentBrowserActKind {
  return ACT_OF_ACTION[kind] ?? 'idle';
}

type Viewer = (act: AgentBrowserAct) => void;
const viewers = new Map<string, Set<Viewer>>();

export function watchAgentBrowserActs(session: string, viewer: Viewer): () => void {
  const watching = viewers.get(session) ?? new Set<Viewer>();
  watching.add(viewer);
  viewers.set(session, watching);
  return () => {
    watching.delete(viewer);
    if (watching.size === 0 && viewers.get(session) === watching) viewers.delete(session);
  };
}

export async function showAgentBrowserAct(
  session: string,
  act: AgentBrowserActKind,
  boxOf?: () => Promise<Record<string, unknown> | null>,
): Promise<void> {
  const watching = viewers.get(session);
  if (watching === undefined) return;
  const box = boxOf === undefined ? null : await boxOf();
  const middleOf = (from: unknown, size: unknown) => Math.round(Number(from) + Number(size) / 2);
  const middle = { x: middleOf(box?.x, box?.width), y: middleOf(box?.y, box?.height) };
  const placed = Number.isFinite(middle.x) && Number.isFinite(middle.y);
  for (const viewer of watching) viewer({ act, ...(placed ? middle : {}) });
}
