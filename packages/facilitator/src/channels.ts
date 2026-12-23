/**
 * Channel accounts give every in-flight settlement its own transaction source, so concurrent
 * settlements never compete for one sequence number. A channel is leased exclusively from the moment
 * a settlement starts until its transaction is final — including while it is pending after a timeout,
 * because a transaction that may still land holds that channel's next sequence number.
 */
export interface ChannelPool {
  /** Every channel address in the pool, leased or not. */
  readonly addresses: readonly string[];
  /**
   * Leases a free channel, waiting up to `waitMs`. Resolves `undefined` when none frees up in time. A
   * `lease` that names its caller stays within that caller's share of the pool (`channelShare`).
   */
  acquire(waitMs: number, lease?: ChannelLease): Promise<string | undefined>;
  /**
   * Returns a channel to the pool. Releasing a free channel is a no-op, and so is releasing one that
   * another lease holds by now when `leaseId` (the lease's `id`) is given.
   */
  release(address: string, leaseId?: string): Promise<void>;
  /**
   * Returns a leased channel to the pool but keeps it out of rotation for `cooldownMs`, doubled for
   * each quarantine since its last plain `release`, up to `MAX_QUARANTINE_FACTOR` times: used when
   * another transaction took the channel's sequence number, so a channel someone else keeps using is
   * not handed straight back to the next settlement. Quarantining a free channel is a no-op.
   * `sequence` is the channel account's sequence number seen at the conflict, kept until the next
   * lease takes it (`takeQuarantineSequence`) or a plain `release` drops it. `leaseId` as in `release`.
   */
  quarantine(address: string, cooldownMs: number, sequence?: string, leaseId?: string): Promise<void>;
  /**
   * The sequence number a leased channel's last quarantine recorded, removed as it is read; undefined
   * when it was not quarantined since its last plain release. The holder compares it with the
   * account's current sequence number: a number that moved means someone still uses the account.
   */
  takeQuarantineSequence(address: string): Promise<string | undefined>;
  /** Number of channels currently leased; a quarantined channel is not leased. */
  inUse(): Promise<number>;
}

/** Who leases a channel. */
export interface ChannelLease {
  /** Unique per lease: only its holder gives the channel back. */
  readonly id: string;
  /** The caller the settlement is for (`CallerContext.subject`); unset = no share applies. */
  readonly caller?: string;
}

/**
 * Channels one caller may hold at a time: three quarters of a pool of four or more, so one caller's
 * burst always leaves some for the others; every channel of a smaller pool.
 */
export function channelShare(channels: number): number {
  return channels < 4 ? channels : channels - Math.floor(channels / 4);
}

/** The longest quarantine, as a multiple of the cooldown: 1, 2, 4, 8, then 16 times. */
export const MAX_QUARANTINE_FACTOR = 16;

/** The cooldown of the `streak`-th quarantine in a row (1-based). */
export function quarantineMs(cooldownMs: number, streak: number): number {
  return cooldownMs * Math.min(MAX_QUARANTINE_FACTOR, 2 ** Math.max(0, streak - 1));
}

/** Process-local pool for the in-process facilitator and tests. */
export class MemoryChannelPool implements ChannelPool {
  readonly addresses: readonly string[];
  private readonly free: string[];
  /** The lease holding each leased channel; undefined when it was taken without one. */
  private readonly leased = new Map<string, ChannelLease | undefined>();
  private readonly waiters: { readonly lease?: ChannelLease; readonly grant: (address: string) => void }[] =
    [];
  /** Quarantines in a row per channel, since its last plain release. */
  private readonly streaks = new Map<string, number>();
  /** The sequence number each quarantined channel's account had at its conflict. */
  private readonly quarantineSequences = new Map<string, string>();

  constructor(addresses: readonly string[]) {
    if (addresses.length === 0) throw new Error("a channel pool needs at least one channel");
    if (new Set(addresses).size !== addresses.length) throw new Error("duplicate channel address");
    this.addresses = [...addresses];
    this.free = [...addresses];
  }

  acquire(waitMs: number, lease?: ChannelLease): Promise<string | undefined> {
    const address = this.withinShare(lease) ? this.free.shift() : undefined;
    if (address !== undefined) {
      this.leased.set(address, lease);
      return Promise.resolve(address);
    }
    if (waitMs <= 0) return Promise.resolve(undefined);

    return new Promise((resolve) => {
      const waiter = {
        ...(lease === undefined ? {} : { lease }),
        grant: (granted: string) => {
          clearTimeout(timer);
          resolve(granted);
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        resolve(undefined);
      }, waitMs);
      this.waiters.push(waiter);
    });
  }

  release(address: string, leaseId?: string): Promise<void> {
    if (!this.holds(address, leaseId)) return Promise.resolve();
    this.streaks.delete(address);
    this.quarantineSequences.delete(address);
    this.handOver(address);
    return Promise.resolve();
  }

  quarantine(address: string, cooldownMs: number, sequence?: string, leaseId?: string): Promise<void> {
    if (!this.holds(address, leaseId)) return Promise.resolve();
    if (sequence === undefined) this.quarantineSequences.delete(address);
    else this.quarantineSequences.set(address, sequence);
    const streak = (this.streaks.get(address) ?? 0) + 1;
    this.streaks.set(address, streak);
    // Neither leased nor free until the cooldown passes.
    this.leased.delete(address);
    setTimeout(
      () => {
        this.handOver(address);
      },
      quarantineMs(cooldownMs, streak),
    ).unref();
    return Promise.resolve();
  }

  takeQuarantineSequence(address: string): Promise<string | undefined> {
    const sequence = this.quarantineSequences.get(address);
    this.quarantineSequences.delete(address);
    return Promise.resolve(sequence);
  }

  /** Whether the channel is leased, by `leaseId` when both are known. */
  private holds(address: string, leaseId: string | undefined): boolean {
    if (!this.leased.has(address)) return false;
    const held = this.leased.get(address)?.id;
    return leaseId === undefined || held === undefined || held === leaseId;
  }

  private withinShare(lease: ChannelLease | undefined): boolean {
    if (lease?.caller === undefined) return true;
    let held = 0;
    for (const other of this.leased.values()) if (other?.caller === lease.caller) held++;
    return held < channelShare(this.addresses.length);
  }

  /** Gives a channel to the first waiter within its share, or back to the free list. */
  private handOver(address: string): void {
    this.leased.delete(address);
    const index = this.waiters.findIndex((waiter) => this.withinShare(waiter.lease));
    const [waiter] = index === -1 ? [] : this.waiters.splice(index, 1);
    if (waiter === undefined) {
      this.free.push(address);
      return;
    }
    this.leased.set(address, waiter.lease);
    waiter.grant(address);
  }

  inUse(): Promise<number> {
    return Promise.resolve(this.leased.size);
  }
}
