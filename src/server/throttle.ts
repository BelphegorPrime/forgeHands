// Failed control bearer attempts, counted per socket address in memory. A guessed token gets a few tries per window, then the address
// waits: the wait doubles with each further failure and is capped, so a brute force cannot run at full speed. The state is not in the
// ledger on purpose: a restart clears it, and the control token is the real secret either way.
export const THROTTLE_FAILURES = 10;
export const THROTTLE_WINDOW_MS = 10 * 60 * 1000;
export const THROTTLE_BASE_MS = 60 * 1000;
export const THROTTLE_CAP_MS = 15 * 60 * 1000;

type Entry = {
  failures: number[];
  strikes: number;
  blockedUntil: number;
};

export class AuthThrottle {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;

  // The clock is a parameter so tests can move time forward without waiting.
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  // The seconds an address must still wait, rounded up, or null when it may try. A refused attempt is not a failure and is not counted.
  refusal(address: string): number | null {
    const entry = this.entries.get(address);
    if (!entry) return null;
    const now = this.now();
    if (entry.blockedUntil <= now) return null;
    return Math.ceil((entry.blockedUntil - now) / 1000);
  }

  recordFailure(address: string): void {
    const now = this.now();
    const entry = this.entries.get(address) ?? { failures: [], strikes: 0, blockedUntil: 0 };
    entry.failures = entry.failures.filter((at) => now - at < THROTTLE_WINDOW_MS);
    entry.failures.push(now);
    // Once an address has been blocked, every later failure blocks it again with a longer wait, so a single extra guess does not reset it.
    if (entry.strikes > 0 || entry.failures.length >= THROTTLE_FAILURES) {
      entry.strikes += 1;
      const wait = Math.min(THROTTLE_BASE_MS * 2 ** (entry.strikes - 1), THROTTLE_CAP_MS);
      entry.blockedUntil = now + wait;
    }
    this.entries.set(address, entry);
    this.prune(now);
  }

  // A correct token clears the address's counter, so a legitimate operator who mistyped a few times starts again.
  recordSuccess(address: string): void {
    this.entries.delete(address);
  }

  // Drops entries that no longer hold any state that matters, so the map does not grow with every address that ever failed once.
  private prune(now: number): void {
    if (this.entries.size < 1024) return;
    for (const [address, entry] of this.entries) {
      const recent = entry.failures.some((at) => now - at < THROTTLE_WINDOW_MS);
      if (!recent && entry.strikes === 0) this.entries.delete(address);
    }
  }
}
