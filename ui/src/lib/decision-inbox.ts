import type { DecisionItem, DecisionPage } from '../types.ts';

// The decision inbox panel's own state, as pure data: the view, the filters, the page and the request that the shown page belongs to.
// Only the answer of the newest request is applied, so a slow earlier answer never replaces a later filter's page.
export type InboxView = 'pending' | 'history';
export type InboxState = {
  view: InboxView;
  repository: string;
  kind: string;
  page: number;
  limit: number;
  request: number;
  loading: boolean;
  failed: boolean;
  data: DecisionPage | null;
};
export type InboxAction =
  | { type: 'view'; view: InboxView }
  | { type: 'repository'; repository: string }
  | { type: 'kind'; kind: string }
  | { type: 'page'; page: number }
  | { type: 'loaded'; request: number; data: DecisionPage }
  | { type: 'failed'; request: number };

export const INBOX_LIMIT = 25;

export function initialInbox(view: InboxView = 'pending'): InboxState {
  return {
    view,
    repository: '',
    kind: '',
    page: 1,
    limit: INBOX_LIMIT,
    request: 0,
    loading: true,
    failed: false,
    data: null,
  };
}

// A filter or view change goes back to the first page; a page change keeps the filters. Every change asks for a new request.
export function reduceInbox(state: InboxState, action: InboxAction): InboxState {
  switch (action.type) {
    case 'view':
      return { ...state, view: action.view, page: 1, request: state.request + 1, loading: true, failed: false };
    case 'repository':
      return {
        ...state,
        repository: action.repository,
        page: 1,
        request: state.request + 1,
        loading: true,
        failed: false,
      };
    case 'kind':
      return { ...state, kind: action.kind, page: 1, request: state.request + 1, loading: true, failed: false };
    case 'page':
      return { ...state, page: Math.max(1, action.page), request: state.request + 1, loading: true, failed: false };
    case 'loaded':
      if (action.request !== state.request) return state;
      return { ...state, loading: false, failed: false, data: action.data };
    case 'failed':
      if (action.request !== state.request) return state;
      return { ...state, loading: false, failed: true, data: null };
  }
}

// The query of one page. Empty filters are left out, so the server's defaults apply.
export function inboxQuery(state: Pick<InboxState, 'view' | 'repository' | 'kind' | 'page' | 'limit'>): string {
  const params = new URLSearchParams({ view: state.view, page: String(state.page), limit: String(state.limit) });
  if (state.repository) params.set('repository', state.repository);
  if (state.kind) params.set('kind', state.kind);
  return '/api/decisions?' + params.toString();
}

// A link from the server's address fields: only an absolute http(s) address without spaces or quotes is used; anything else is text.
export function safeHref(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\s"'<>]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

// What a viewer may read about currentness: an expired or stored-stale decision is said so; a pending one is only "recorded" (status reads
// never ask the forge, so the head is not re-checked here).
export function currentnessOf(item: DecisionItem): 'expired' | 'stale' | 'recorded' | 'closed' {
  if (item.status === 'expired') return 'expired';
  if (item.stale || item.status === 'stale') return 'stale';
  if (item.status === 'pending' || item.status === 'deferred') return 'recorded';
  return 'closed';
}

// The comment that answers an open decision, as the operator writes it on the issue. Nothing is sent from the dashboard.
export function answerCommand(item: DecisionItem): string {
  return `/decision ${item.id} ${item.version} <retry|reject|defer> <reason>`;
}
