import type { DirectConfig, Logger } from '../types.ts';
import type { Forge } from '../types/forge.ts';
import type { JobLedger } from '../store/jobs.ts';
import { digestDue, collectDigest, collectFixes } from './digest.ts';
import type { Notifier } from './index.ts';
import { digestIsEmpty, digestMessage } from './texts.ts';
import { isDry } from '../dry.ts';

// The daily digest: one message a day, sent once per local date. The dispatcher hands over what it knows through this host; the sender
// keeps only the date it last sent, so a restart with a ledger that already has the date does not send it twice.
export interface DigestHost {
  config(): DirectConfig;
  jobs(): JobLedger;
  forge(): Forge;
  logger(): Logger;
  notifier(): Pick<Notifier, 'wants' | 'notify'>;
  waiting(): Parameters<typeof collectDigest>[2];
  cooldowns(): Parameters<typeof collectDigest>[3];
  inbox(): Parameters<typeof collectDigest>[5];
  // True while the operator inbox has not taken its first snapshot yet (bounded by the caller's 30 minutes).
  inboxStillStarting(now: number): boolean;
}

export class DailyDigest {
  host: DigestHost;
  // The local date of the last digest this process sent or decided on (the ledger keeps the one that was committed).
  done: string | undefined;

  constructor(host: DigestHost) {
    this.host = host;
  }

  async send(now: number): Promise<boolean> {
    const { digest, language } = this.host.config().notify;
    const timezone = this.host.config().timezone;
    if (!digest || !this.host.notifier().wants('digest')) return false;
    const dry = isDry(this.host.config());
    const { due, date } = digestDue(digest, timezone, now, this.done ?? this.host.jobs().meta.digest_sent);
    if (!due) return false;
    try {
      const data = collectDigest(
        this.host.config(),
        this.host.jobs(),
        [...this.host.waiting()],
        this.host.cooldowns(),
        now,
        this.host.inbox(),
      );
      // A startup refresh is asynchronous. Do not mark an otherwise empty digest as done before the inbox
      // has had a chance to discover work. Bound the delay so a permanently unavailable forge cannot hold it.
      if (digestIsEmpty(data) && this.host.inboxStillStarting(now)) return false;
      // The follow-up figure is read from the forge only when a digest goes out: it is shown in a digest and never sends one by itself.
      if (!digestIsEmpty(data))
        data.fixes = await collectFixes(
          this.host.config(),
          this.host.jobs(),
          this.host.forge(),
          now,
          this.host.logger(),
        );
      const message = digestMessage(language, data, this.host.config().allowedRepos.size > 1);
      if (message) this.host.notifier().notify(message);
    } catch (error) {
      this.host.logger().error('could not build the digest:', error.message);
      return false;
    }
    if (dry) {
      this.done = date;
      return false;
    }
    // The message is out; if the ledger refuses the date, keep it in memory so this process does not send the day's digest twice.
    try {
      await this.host.jobs().commitMeta('digest_sent', () => date, now);
    } catch (error) {
      this.host.logger().error('persist failed:', error.message);
      this.done = date;
    }
    return true;
  }
}
