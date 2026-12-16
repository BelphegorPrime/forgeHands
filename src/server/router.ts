import { addRoute, createRouter, findRoute, type RouterContext } from 'rou3';

// A route table for one part of the server. A path is exact (`/api/x`) or a prefix (`/assets/**`), and the table never
// matches a path that the hand-written checks before it would have refused.
export interface RouteEntry<T> {
  method: string;
  path: string;
  data: T;
}

export type RouteTable<T> = RouterContext<{ path: string; data: T }>;

export function createRouteTable<T>(entries: readonly RouteEntry<T>[]): RouteTable<T> {
  const table = createRouter<{ path: string; data: T }>();
  for (const { method, path, data } of entries) addRoute(table, method, path, { path, data });
  return table;
}

// rou3 ignores one trailing slash and lets `/assets/**` match `/assets` too. The server has always answered those paths
// as unknown, so the match is refused here, before a route can be served on a path it never claimed.
export function matchRoute<T>(table: RouteTable<T>, method: string | undefined, pathname: string): T | undefined {
  const hit = findRoute(table, method, pathname, { params: false });
  if (!hit) return undefined;
  const { path, data } = hit.data;
  if (path.endsWith('/**')) return pathname.startsWith(path.slice(0, -2)) ? data : undefined;
  return pathname === path ? data : undefined;
}
