// How much a server does for its clients: how often it sends their calls and
// takes their uploads, and how many calls may wait for its wallet.

import { isIP } from 'node:net';

/**
 * What the rate limits count a client under: its IPv4 address, or the /64
 * network of its IPv6 address. One visitor usually holds a whole /64 and could
 * take a fresh address from it for every request.
 */
export function clientKey(address: string): string {
  const bare = address.replace(/%.*$/, '').toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
  if (mapped) return mapped[1]!;
  if (isIP(bare) !== 6 || bare === '::1') return bare;
  return `${ipv6Groups(bare).slice(0, 4).join(':')}::/64`;
}

/** The eight groups of an IPv6 address, without leading zeros. */
function ipv6Groups(address: string): string[] {
  // A dotted IPv4 tail stands for the last two groups, which no caller reads.
  const groups = (text: string) => (text === '' ? [] : text.split(':').flatMap((group) => (group.includes('.') ? ['0', '0'] : [group])));
  const [head = '', tail] = address.split('::');
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const zeros: string[] = Array(8 - left.length - right.length).fill('0');
  return [...left, ...zeros, ...right].map((group) => parseInt(group, 16).toString(16));
}

/**
 * The server will not do what a client asked. `status` is the HTTP status to
 * answer with. `retry` says whether the same request may be made again: not
 * when it was refused for good, and not when it was sent and may yet land.
 */
export class RelayRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retry = status !== 422,
  ) {
    super(message);
  }
}

/**
 * How many calls the server has paid for in the last hour, against how many
 * it pays for. Only calls that went out count: one refused before it was
 * sent costs nothing. Anyone can sign calls with keys that cost nothing,
 * from as many addresses as they hold, so the limits per client do not
 * bound what the server spends; this does.
 */
export class HourlyBudget {
  /** When each call of the last hour went out, oldest first. */
  private readonly sent: number[] = [];

  constructor(
    readonly perHour: number,
    private readonly nowMs: () => number = Date.now,
  ) {}

  /** Seconds until one more call fits, or 0 when one fits now. */
  waitSeconds(): number {
    this.forgetOld();
    if (this.sent.length < this.perHour) return 0;
    return Math.max(1, Math.ceil((this.sent[0]! + HOUR_MS - this.nowMs()) / 1000));
  }

  charge(): void {
    this.forgetOld();
    this.sent.push(this.nowMs());
  }

  private forgetOld(): void {
    const since = this.nowMs() - HOUR_MS;
    let old = 0;
    while (old < this.sent.length && this.sent[old]! <= since) old++;
    this.sent.splice(0, old);
  }
}

const HOUR_MS = 3_600_000;

export type RateLimit = {
  /** How many requests one client may make in a burst. */
  burst: number;
  /** How many more it earns per minute. */
  perMinute: number;
};

/**
 * A token bucket per client. Clients are told apart by network address, which
 * is kept in memory only and never written anywhere.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly limit: RateLimit,
    private readonly nowMs: () => number = Date.now,
  ) {}

  /** Takes one token. Returns the seconds to wait when there is none. */
  take(client: string): { ok: true } | { ok: false; retryAfter: number } {
    const now = this.nowMs();
    const perMs = this.limit.perMinute / 60_000;
    const bucket = this.buckets.get(client) ?? { tokens: this.limit.burst, at: now };
    bucket.tokens = Math.min(this.limit.burst, bucket.tokens + (now - bucket.at) * perMs);
    bucket.at = now;
    this.buckets.set(client, bucket);
    if (bucket.tokens < 1) return { ok: false, retryAfter: Math.ceil((1 - bucket.tokens) / perMs / 1000) };
    bucket.tokens -= 1;
    return { ok: true };
  }

  /** Forgets clients whose bucket is full again. Call from time to time. */
  sweep(): void {
    const now = this.nowMs();
    const perMs = this.limit.perMinute / 60_000;
    for (const [client, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.at) * perMs >= this.limit.burst) this.buckets.delete(client);
    }
  }
}

/**
 * Runs wallet jobs, one at a time on each wallet. Each transaction of a
 * wallet takes its next nonce, so a wallet sends one and waits for it before
 * the next. With several wallets, as many jobs run at once. Wallet 0 is the
 * server wallet: some jobs need it, and others take it only when no other
 * wallet is free and able to pay.
 */
export class Lanes {
  private readonly busy: boolean[];
  private readonly queue: { mainOnly: boolean; start: (lane: number) => void }[] = [];
  private running = 0;
  private drained: (() => void)[] = [];

  /**
   * @param count how many wallets
   * @param maxWaiting how many jobs may run or wait before newcomers are turned away
   * @param usable whether a wallet other than the first can pay for a job now
   */
  constructor(
    count: number,
    private readonly maxWaiting: number,
    private readonly usable: (lane: number) => boolean = () => true,
  ) {
    this.busy = Array.from({ length: Math.max(1, count) }, () => false);
  }

  /** Jobs running or waiting. */
  get length(): number {
    return this.running + this.queue.length;
  }

  /**
   * Runs a job on a free wallet, after the jobs that came before it. A job
   * that needs the server wallet itself waits for it. Throws at once when too
   * many are waiting.
   */
  run<T>(job: (lane: number) => Promise<T>, options: { mainOnly?: boolean } = {}): Promise<T> {
    if (this.length >= this.maxWaiting) {
      throw new RelayRefused(503, 'The server is busy sending calls for others. Try again in a minute');
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        mainOnly: options.mainOnly ?? false,
        start: (lane) => {
          Promise.resolve()
            .then(() => job(lane))
            .then(resolve, reject)
            .finally(() => {
              this.busy[lane] = false;
              this.running -= 1;
              this.pump();
            });
        },
      });
      this.pump();
    });
  }

  /** Wakes up waiting jobs when a wallet that could not pay may pay again. */
  wake(): void {
    this.pump();
  }

  /** Resolves when no job is running or waiting. */
  idle(): Promise<void> {
    if (this.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.drained.push(resolve));
  }

  private freeLane(mainOnly: boolean): number | null {
    if (!mainOnly) {
      for (let lane = 1; lane < this.busy.length; lane++) {
        if (!this.busy[lane] && this.usable(lane)) return lane;
      }
    }
    return this.busy[0] ? null : 0;
  }

  private pump(): void {
    for (let i = 0; i < this.queue.length; ) {
      const lane = this.freeLane(this.queue[i]!.mainOnly);
      if (lane === null) {
        i += 1;
        continue;
      }
      const [next] = this.queue.splice(i, 1);
      this.busy[lane] = true;
      this.running += 1;
      next!.start(lane);
    }
    if (this.length === 0) {
      for (const resolve of this.drained.splice(0)) resolve();
    }
  }
}
