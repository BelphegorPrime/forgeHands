import { createHash } from 'node:crypto';

// The status page and the dashboard are HTML that no other site may frame, and that runs only its own code.
// X-Frame-Options covers clients that ignore frame-ancestors.
const FRAMING = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
} as const;

// The status page has one inline stylesheet, allowed by its hash: no script, no 'unsafe-inline'.
export function statusPageHeaders(stylesheet: string): Record<string, string> {
  const hash = createHash('sha256').update(stylesheet).digest('base64');
  return {
    'content-security-policy': `default-src 'self'; style-src 'sha256-${hash}'; frame-ancestors 'none'`,
    ...FRAMING,
  };
}

// The dashboard loads its own script and stylesheet from the same origin. Its WebSocket is named ws: and wss: explicitly,
// because not every browser applies 'self' to WebSocket connections.
export const DASHBOARD_PAGE_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'",
  ...FRAMING,
};
