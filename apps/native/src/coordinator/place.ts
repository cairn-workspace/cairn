export type Place = { kind: 'main' } | { kind: 'channel'; projectId: string };

const COORDINATOR_PARAMS = new Set(['project', 'chat', 'thread', 'msg', 'chief']);

export function placeOf(path: string): Place | null {
  const at = path.indexOf('?');
  const pathname = at < 0 ? path : path.slice(0, at);
  if (pathname !== '/app' && pathname !== '/app/') return null;
  const params = new URLSearchParams(at < 0 ? '' : path.slice(at + 1));
  for (const key of params.keys()) if (!COORDINATOR_PARAMS.has(key)) return null;
  const project = params.get('project');
  return project === null || project === ''
    ? { kind: 'main' }
    : { kind: 'channel', projectId: project };
}

export function pathOf(place: Place): string {
  return place.kind === 'main'
    ? '/app'
    : `/app?project=${encodeURIComponent(place.projectId)}&chat=1`;
}
