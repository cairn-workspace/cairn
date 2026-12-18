export const GLOBAL_PARAMS: readonly string[] = ['scenario', 'sim'];

const COORDINATOR_PATH = '/app';

export interface AppTarget {
  pathname: string;
  search: string;
  hash: string;
}

export interface Place {
  pathname?: string;
  search: string;
  hash?: string;
}

type ParamsSource = string | URLSearchParams;

function split(destination: string): { pathname: string; own: URLSearchParams; hash: string } {
  const hashAt = destination.indexOf('#');
  const hash = hashAt < 0 ? '' : destination.slice(hashAt);
  const rest = hashAt < 0 ? destination : destination.slice(0, hashAt);
  const queryAt = rest.indexOf('?');
  return {
    pathname: queryAt < 0 ? rest : rest.slice(0, queryAt),
    own: new URLSearchParams(queryAt < 0 ? '' : rest.slice(queryAt + 1)),
    hash,
  };
}

function query(params: URLSearchParams): string {
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

export function inAppTo(
  destination: string,
  current: ParamsSource,
  options: { carry?: readonly string[] } = {},
): AppTarget {
  const { pathname, own, hash } = split(destination);
  const from = new URLSearchParams(current);
  const next = new URLSearchParams();
  const keep =
    pathname === COORDINATOR_PATH ? [...GLOBAL_PARAMS, ...(options.carry ?? [])] : GLOBAL_PARAMS;
  for (const key of keep) {
    const value = from.get(key);
    if (value !== null) next.set(key, value);
  }
  for (const [key, value] of own) {
    if (!GLOBAL_PARAMS.includes(key) || !next.has(key)) next.set(key, value);
  }
  return { pathname, search: query(next), hash };
}

export function inAppHref(
  destination: string,
  current: ParamsSource,
  options: { carry?: readonly string[] } = {},
): string {
  const { pathname, search, hash } = inAppTo(destination, current, options);
  return `${pathname}${search}${hash}`;
}

export function sameSurfaceTo(
  place: Place & { pathname: string },
  edit?: (params: URLSearchParams) => URLSearchParams,
): AppTarget {
  const params = new URLSearchParams(place.search);
  const edited = edit === undefined ? params : edit(params);
  return { pathname: place.pathname, search: query(edited), hash: place.hash ?? '' };
}
