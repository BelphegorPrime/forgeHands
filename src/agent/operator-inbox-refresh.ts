import type { Forge } from '../forge/index.ts';
import { forgeTraits } from '../forge/traits.ts';
import type { DirectConfig, Logger } from '../types.ts';
import type { OperatorInbox } from './operator-inbox.ts';

/** What the inbox scan needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface OperatorInboxRefreshHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly logger: Logger;
  readonly now: () => number;
  readonly inbox: OperatorInbox;
  forgeLoginForToken(
    token: string | undefined,
    options?: { fresh?: boolean; logFailure?: boolean },
  ): Promise<string | undefined>;
}

/**
 * Reads the operator inbox from the forge. Concurrent calls share one read, and the logins of the agent tokens are verified a few at a
 * time and kept for fifteen minutes, so a scan never sends the whole identity check at once.
 */
export class OperatorInboxRefresh {
  private readonly host: OperatorInboxRefreshHost;
  private inboxRead?: Promise<void>;
  private inboxLogins = new Map<string, { login: string; until: number }>();
  private inboxIdentityCursor = 0;

  constructor(host: OperatorInboxRefreshHost) {
    this.host = host;
  }

  // Keep the scanner independent of queue locks and notifier settings. Resolve only configured account identities.
  refresh(): Promise<void> {
    if (this.inboxRead) return this.inboxRead;
    this.inboxRead = this.readOperatorInbox()
      .catch(() => {
        this.host.logger.error('Operator inbox: refresh failed');
      })
      .finally(() => {
        this.inboxRead = undefined;
      });
    return this.inboxRead;
  }

  private async readOperatorInbox(): Promise<void> {
    if (!this.host.config.forgeAccess || !this.host.forge.listIssues) return;
    if (!this.host.config.humanLogin || !this.host.forge.listIssueCommentPage) {
      return this.host.inbox.refresh(undefined);
    }
    const tokens = [
      ...new Set(
        [
          this.host.config.forgeAccess.token,
          this.host.config.agentSecrets[forgeTraits(this.host.config).tokenSecret],
          ...[...this.host.config.routes.values()]
            .filter((route) => route.kind === 'issue' && route.forgejoTokenSecret)
            .map((route) => this.host.config.agentSecrets[route.forgejoTokenSecret!]),
        ].filter((token): token is string => Boolean(token)),
      ),
    ];
    const now = this.host.now();
    const due = tokens.filter((token) => (this.inboxLogins.get(token)?.until ?? -Infinity) <= now);
    const rotated = due.length ? this.inboxIdentityCursor % due.length : 0;
    for (const token of [...due.slice(rotated), ...due.slice(0, rotated)].slice(0, 4)) {
      const login = await this.host.forgeLoginForToken(token, { fresh: true, logFailure: false });
      if (login) this.inboxLogins.set(token, { login, until: now + 15 * 60_000 });
      else this.host.logger.error('Operator inbox: an agent identity could not be verified');
    }
    this.inboxIdentityCursor += 4;
    const identities = tokens.map((token) => this.inboxLogins.get(token));
    // An incomplete identity read is not proof that a formerly observed question disappeared.
    const allKnown = identities.every((identity) => identity && identity.until > now);
    return this.host.inbox.refresh(allKnown ? identities.map((identity) => identity!.login) : undefined);
  }
}
