// GitHub's webhooks, as ForgeHands reads them. GitHub sends the same issue, pull request, comment and push payloads as Forgejo, so those go
// through the shared normalizer. Three things differ and are translated here, at the edge: a pull request's new commits arrive as
// `synchronize` (the normalizer knows that name too), a review arrives as `pull_request_review` with a state instead of its own event name,
// and a finished run arrives as `workflow_run`, which the Gitea normalizer already reads. Anything else is of no interest.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { ForgeEvent, Json, NormalizedEvent } from '../../types.ts';
import { type NormalizeOptions, normalizeEvent } from '../../webhook/events.ts';
import { normalizeGiteaEvent } from '../gitea/webhook.ts';

// X-Hub-Signature-256 is "sha256=" and the hex HMAC of the raw body under the webhook secret.
export function verifyGitHubSignature(secret: string, raw: Buffer, header: unknown): boolean {
  if (typeof header !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'), 'hex');
  const actual = Buffer.from(header.slice('sha256='.length), 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// The delivery id GitHub sends with each delivery; without a usable one the id is derived from the event and the body, as for Forgejo.
export function githubDeliveryId(headers: IncomingHttpHeaders, raw: Buffer, event: unknown): string {
  const candidate = headers['x-github-delivery'];
  if (typeof candidate === 'string' && /^[a-zA-Z0-9-]{1,160}$/.test(candidate)) return candidate;
  return createHash('sha256')
    .update(String(event) + ':')
    .update(raw)
    .digest('hex');
}

// A GitHub review state, as the shared normalizer names its events.
const REVIEW_NAMES: Record<string, string> = {
  approved: 'pull_request_review_approved',
  changes_requested: 'pull_request_review_rejected',
  commented: 'pull_request_review_comment',
};

export function normalizeGitHubEvent(
  event: unknown,
  payload: Json,
  allowedRepos: Set<string>,
  labels: string[],
  options: NormalizeOptions,
): NormalizedEvent | null {
  if (event === 'workflow_run') {
    const normalized = normalizeGiteaEvent(event, payload, allowedRepos, labels, options);
    return normalized && ({ ...normalized, source: 'github' } as ForgeEvent);
  }
  if (event === 'pull_request_review') {
    const review =
      payload && typeof payload === 'object' ? (payload as { review?: { state?: string } }).review : undefined;
    const name =
      payload?.action === 'submitted' && review?.state ? REVIEW_NAMES[review.state.toLowerCase()] : undefined;
    if (!name) return null;
    return withSource(normalizeEvent(name, payload, allowedRepos, labels, options));
  }
  if (typeof event !== 'string') return null;
  if (event === 'pull_request' || event === 'issues' || event === 'issue_comment' || event === 'push') {
    return withSource(normalizeEvent(event, payload, allowedRepos, labels, options));
  }
  return null;
}

function withSource(normalized: NormalizedEvent | null): NormalizedEvent | null {
  return normalized && ({ ...normalized, source: 'github' } as NormalizedEvent);
}
