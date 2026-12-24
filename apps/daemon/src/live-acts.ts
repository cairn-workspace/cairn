export type LiveActKind =
  | 'idle'
  | 'observe'
  | 'click'
  | 'drag'
  | 'scroll'
  | 'text'
  | 'key'
  | 'navigate'
  | 'app'
  | 'transfer'
  | 'record'
  | 'system';

export interface LiveAct {
  act: LiveActKind;
  x?: number;
  y?: number;
}

const ACT_OF_PAGE_ACTION: Readonly<Record<string, LiveActKind>> = {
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
  open: 'navigate',
  upload: 'transfer',
  download: 'transfer',
};

export function actOfPageAction(kind: string): LiveActKind {
  return ACT_OF_PAGE_ACTION[kind] ?? 'idle';
}

type Viewer = (act: LiveAct) => void;
const viewers = new Map<string, Set<Viewer>>();

export function watchLiveActs(screen: string, viewer: Viewer): () => void {
  const watching = viewers.get(screen) ?? new Set<Viewer>();
  watching.add(viewer);
  viewers.set(screen, watching);
  return () => {
    watching.delete(viewer);
    if (watching.size === 0 && viewers.get(screen) === watching) viewers.delete(screen);
  };
}

export async function showLiveAct(
  screen: string,
  read: () => LiveAct | null | Promise<LiveAct | null>,
): Promise<void> {
  const watching = viewers.get(screen);
  if (watching === undefined) return;
  const act = await read();
  if (act !== null) for (const viewer of watching) viewer(act);
}
