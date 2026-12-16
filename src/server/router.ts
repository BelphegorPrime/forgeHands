import { addRoute, createRouter, findRoute, type RouterContext } from 'rou3';

// The route table of the server. A path is exact (`/api/x`) or a prefix (`/assets/**`); a route with no method answers any
// method. The matching is rou3's: one trailing slash is ignored, and a prefix route also matches the bare prefix.
export interface RouteEntry<T> {
  method: string | undefined;
  path: string;
  data: T;
}

export type RouteTable<T> = RouterContext<T>;

export function createRouteTable<T>(entries: readonly RouteEntry<T>[]): RouteTable<T> {
  const table = createRouter<T>();
  for (const { method, path, data } of entries) addRoute(table, method, path, data);
  return table;
}

export function matchRoute<T>(table: RouteTable<T>, method: string | undefined, pathname: string): T | undefined {
  return findRoute(table, method, pathname)?.data;
}
