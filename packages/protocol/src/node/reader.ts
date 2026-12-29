// A copy of a market's state, built from the events of its two contracts.
//
// The contracts keep their records in mappings, which nobody can list. Every
// change to them comes with an event, though, so a reader that applies the
// events in order from the block the market started in holds the same
// records. It keeps them in a file between runs and reads only what is new.
// If the chain under the copy changes, as a restarted local network or a
// reorganisation does, it starts again from the beginning.

import { renameSync, readFileSync, writeFileSync } from 'node:fs';
import { decodeEventLog, formatLog, numberToHex, type Log, type PublicClient, type RpcLog } from 'viem';
import { hashOf, hashOrNull, type Hex } from '../bytes.js';
import { escrowAbi, slotIdOf, type EscrowState, type SlotRecord, type TaskRecord } from '../escrow.js';
import { flagIdOf, registryAbi, type FlagRecord, type RegistryState, type ServerRecord } from '../registry.js';

export type MarketAddresses = { escrow: string; registry: string };

/**
 * What changed in the copy since the last time it was asked. With `full`,
 * it is the whole copy instead, and whoever keeps a copy of their own
 * replaces it with this one.
 */
export type MarketChanges = {
  full: boolean;
  escrow: EscrowState;
  servers: ServerRecord[];
  /** Keys of servers that left the registry. */
  serversGone: string[];
  /** Flags as they are now, of registered servers. */
  flags: FlagRecord[];
  /** Flags taken back, or no longer stood behind because their server left: as they were. */
  flagsGone: FlagRecord[];
};

/** The copy is written to its file at most this often, in milliseconds: anything newer is read again after a restart. */
const SAVE_EVERY_MS = 60_000;

type Snapshot = MarketAddresses & {
  format: 1;
  chainId: number;
  startBlock: number;
  /**
   * The hash of the block the market starts in, once read. Missing in a copy
   * made before it was kept.
   */
  startHash?: string | null;
  /** The last block applied, and its hash. Null before the first. */
  block: number | null;
  blockHash: string | null;
  /** Block time of the last block applied. */
  time: number;
  tasks: TaskRecord[];
  slots: SlotRecord[];
  servers: [string, string][];
  /** The flags of the servers named in `flagsFrom`, registered or not. */
  flags: FlagRecord[];
  /** Whose flags the copy keeps; null, or missing in a copy made before it was asked, for everyone's. */
  flagsFrom?: string[] | null;
};

export type ReaderOptions = {
  chainId: number;
  confirmations: number;
  logChunk: number;
  /** Where the copy is kept between runs. Null keeps it in memory only. */
  file: string | null;
  /**
   * The servers whose flags the copy keeps; flags of any other are passed
   * over as they are read. Anyone can add a server to the registry and flag
   * any task with it, so a copy of everyone's flags grows with whatever an
   * attacker pays fees for. Left out, every flag is kept.
   */
  flagsFrom?: Iterable<string>;
  log?: (line: string) => void;
};

const lower = (address: string) => address.toLowerCase();

/**
 * When an endpoint refuses a request for logs because it spans too many
 * blocks, the span to ask for instead: the limit the endpoint names, or half
 * the span. Null when the error is about something else, or the span is one
 * block already.
 *
 * Public endpoints answer for a few hundred blocks at most (Base's own, 200),
 * and providers differ, so a reader learns the limit from the refusal.
 */
export function narrowerLogSpan(error: unknown, span: number): number | null {
  if (span <= 1) return null;
  const texts: string[] = [];
  let status: unknown;
  for (let cause: unknown = error, depth = 0; cause instanceof Error && depth < 8; cause = cause.cause, depth++) {
    const part = cause as Error & { details?: unknown; shortMessage?: unknown; status?: unknown };
    texts.push(part.message);
    if (typeof part.details === 'string') texts.push(part.details);
    if (typeof part.shortMessage === 'string') texts.push(part.shortMessage);
    status ??= part.status;
  }
  const text = texts.join('\n');
  // The machine that answered is behind the one that gave the head. A narrower
  // span does not help, and the numbers in the message are not a limit.
  if (/beyond (the )?(current )?head/i.test(text)) return null;
  const aboutSpan = /block range|range (is )?too (large|wide|big)|limited to a \d+|\d+[\s-]*(blocks?\s*)?range|range.*exceed|exceed.*range/i;
  if (status !== 413 && !aboutSpan.test(text)) return null;
  const named = /(\d+)[\s-]*(?:blocks?\s*)?range/i.exec(text);
  const limit = named ? Number(named[1]) : NaN;
  return Number.isSafeInteger(limit) && limit >= 1 && limit < span ? limit : Math.max(1, Math.floor(span / 2));
}

export class MarketReader {
  private tasks = new Map<string, TaskRecord>();
  private slots = new Map<string, SlotRecord>();
  private servers = new Map<string, string>();
  private flags = new Map<string, FlagRecord>();
  private block: number | null = null;
  private blockHash: string | null = null;
  /** The hash of the block the market starts in, once read; kept in the file with the rest. */
  private startHash: string | null = null;
  private time = 0;
  /** The sync in progress: a second caller waits for it, so no event is applied twice. */
  private syncing: Promise<unknown> = Promise.resolve();
  /** The most blocks one request for logs spans: the setting, or less once the endpoint has refused that. */
  private logSpan: number;
  /** Whose flags are kept; null for everyone's. */
  private readonly flagsFrom: ReadonlySet<string> | null;
  /** True until the whole copy has been handed out by `changes()`, and again after it is read anew. */
  private full = true;
  /** What changed since `changes()` was last called. For a flag, what it was then: null when no flag counted. */
  private changed = { tasks: new Set<string>(), slots: new Set<string>(), servers: new Set<string>(), flags: new Map<string, FlagRecord | null>() };
  /** When the copy was last written to its file, by `Date.now()`. */
  private savedAt = 0;

  constructor(
    private readonly client: PublicClient,
    readonly market: MarketAddresses,
    readonly startBlock: number,
    private readonly options: ReaderOptions,
  ) {
    this.logSpan = Math.max(1, options.logChunk);
    this.flagsFrom = options.flagsFrom === undefined ? null : new Set([...options.flagsFrom].map(lower));
    if (options.file !== null) this.load(options.file);
  }

  /** A reader for the market whose registry is at `registry`. */
  static async open(client: PublicClient, registry: string, options: ReaderOptions): Promise<MarketReader> {
    const address = registry as Hex;
    const [escrow, startBlock] = await Promise.all([
      client.readContract({ address, abi: registryAbi, functionName: 'escrow' }),
      client.readContract({ address, abi: registryAbi, functionName: 'startBlock' }),
    ]);
    return new MarketReader(client, { escrow: lower(escrow), registry: lower(registry) }, Number(startBlock), options);
  }

  /**
   * The hash of the block the market starts in. It is read from the chain once
   * and kept with the copy, because an endpoint may stop giving blocks that
   * old: free plans of providers keep minutes to months of history. While the
   * copy's last block still stands at its height with its hash, the chain is
   * the one the copy was made from, and so is the block the market starts in.
   */
  async startBlockHash(): Promise<string> {
    if (this.startHash !== null && this.block !== null) {
      const head = Number(await this.client.getBlockNumber({ cacheTime: 0 }));
      if (this.block <= head && !(await this.chainChanged(head))) return this.startHash;
    }
    const start = await this.client.getBlock({ blockNumber: BigInt(this.startBlock) });
    this.startHash = start.hash;
    return start.hash;
  }

  /** The block the copy is up to date with, and its time. */
  get asOf(): { block: number | null; time: number } {
    return { block: this.block, time: this.time };
  }

  escrow(): EscrowState {
    return { tasks: [...this.tasks.values()].map((task) => ({ ...task })), slots: [...this.slots.values()].map((slot) => ({ ...slot })) };
  }

  registry(): RegistryState {
    const servers = [...this.servers].map(([key, url]) => ({ key, url }));
    const flags = [...this.flags.keys()].flatMap((id) => this.counted(id) ?? []);
    return { escrow: this.market.escrow, servers, flags };
  }

  /**
   * What changed since the last call; the whole copy on the first call, and
   * on the first after the chain is read anew or `resendAll` is called. The
   * work is in proportion to what changed, not to the size of the market.
   */
  changes(): MarketChanges {
    if (this.full) {
      this.full = false;
      this.clearChanged();
      const { servers, flags } = this.registry();
      return { full: true, escrow: this.escrow(), servers, serversGone: [], flags, flagsGone: [] };
    }
    const { tasks, slots, servers, flags } = this.changed;
    const result: MarketChanges = {
      full: false,
      escrow: {
        tasks: [...tasks].flatMap((id) => {
          const task = this.tasks.get(id);
          return task ? [{ ...task }] : [];
        }),
        slots: [...slots].flatMap((id) => {
          const slot = this.slots.get(id);
          return slot ? [{ ...slot }] : [];
        }),
      },
      servers: [],
      serversGone: [],
      flags: [],
      flagsGone: [],
    };
    for (const key of servers) {
      const url = this.servers.get(key);
      if (url === undefined) result.serversGone.push(key);
      else result.servers.push({ key, url });
    }
    for (const [id, before] of flags) {
      const now = this.counted(id);
      if (now !== null) result.flags.push(now);
      else if (before !== null) result.flagsGone.push(before);
    }
    this.clearChanged();
    return result;
  }

  /** Makes the next `changes()` hand out the whole copy: for a caller whose own copy may have missed some. */
  resendAll(): void {
    this.full = true;
  }

  /** A flag as it counts: kept, and of a server in the registry, which stands behind it. Null otherwise. */
  private counted(id: string): FlagRecord | null {
    const flag = this.flags.get(id);
    return flag !== undefined && this.servers.has(flag.server) ? { ...flag } : null;
  }

  /** Notes that a flag may change, with what it was before the first change since the last `changes()`. */
  private flagChanging(id: string): void {
    if (!this.changed.flags.has(id)) this.changed.flags.set(id, this.counted(id));
  }

  /** Notes that a server, and so whether its flags count, may change. */
  private serverChanging(server: string): void {
    // Only the servers whose flags are kept have any here.
    if (this.keepsFlagsOf(server)) {
      for (const flag of this.flags.values()) if (flag.server === server) this.flagChanging(flag.id);
    }
    this.changed.servers.add(server);
  }

  private clearChanged(): void {
    this.changed = { tasks: new Set(), slots: new Set(), servers: new Set(), flags: new Map() };
  }

  /** Reads what happened since the last call. Returns true when anything changed. Calls take turns. */
  sync(): Promise<boolean> {
    const run = this.syncing.then(
      () => this.syncOnce(),
      () => this.syncOnce(),
    );
    this.syncing = run.catch(() => undefined);
    return run;
  }

  /** True when the chain under the copy is another one: the copy's last block is not there, or has another hash. */
  private async chainChanged(head: number): Promise<boolean> {
    if (this.block === null) return false;
    if (this.block > head) {
      // An endpoint that is behind looks like this, and so does a local chain
      // started again. Only the second has lost the market's contracts.
      const code = await this.client.getCode({ address: this.market.registry as Hex });
      return code === undefined || code === '0x';
    }
    const known = await this.client.getBlock({ blockNumber: BigInt(this.block) });
    return known.hash !== this.blockHash;
  }

  private async syncOnce(): Promise<boolean> {
    const head = Number(await this.client.getBlockNumber({ cacheTime: 0 }));
    const target = head - this.options.confirmations;
    let changed = false;

    if (await this.chainChanged(head)) {
      this.options.log?.('the chain is not the one the copy of the market was made from; reading it again from the start');
      this.reset();
      changed = true;
    }
    const before = this.block;

    // A reading from the market's first block, the first or one anew after the
    // chain changed, takes that block's hash too: the endpoint gives blocks that
    // old now, and may not by the time the server starts again.
    if (this.block === null && this.startHash === null && this.startBlock <= target) {
      this.startHash = (await this.client.getBlock({ blockNumber: BigInt(this.startBlock) })).hash;
    }
    let from = this.block === null ? this.startBlock : this.block + 1;
    while (from <= target) {
      const to = Math.min(target, from + this.logSpan - 1);
      let logs: Log[];
      try {
        logs = await this.logs(from, to);
      } catch (error) {
        const narrower = narrowerLogSpan(error, to - from + 1);
        if (narrower === null) throw error;
        this.logSpan = narrower;
        this.options.log?.(`the endpoint gives logs for fewer blocks at a time; asking for ${narrower} at most`);
        continue;
      }
      for (const log of logs) changed = this.apply(log) || changed;
      const block = await this.client.getBlock({ blockNumber: BigInt(to) });
      this.block = to;
      this.blockHash = block.hash;
      this.time = Number(block.timestamp);
      from = to + 1;
    }
    if (this.options.file !== null && (changed || this.block !== before) && Date.now() - this.savedAt >= SAVE_EVERY_MS) {
      this.save(this.options.file);
    }
    return changed;
  }

  /**
   * The market's logs in a span of blocks. Asked once without the transport's
   * own retries: an endpoint answers a span that is too wide with HTTP 413,
   * which the transport would repeat for half a minute before the reader saw
   * the limit the answer names. Any other failure is asked again with them.
   */
  private async logs(from: number, to: number): Promise<Log[]> {
    const address = [this.market.escrow as Hex, this.market.registry as Hex];
    try {
      const raw = await this.client.request(
        { method: 'eth_getLogs', params: [{ address, fromBlock: numberToHex(from), toBlock: numberToHex(to) }] },
        { retryCount: 0 },
      );
      return (raw as RpcLog[]).map((log) => formatLog(log));
    } catch (error) {
      if (narrowerLogSpan(error, to - from + 1) !== null) throw error;
      return this.client.getLogs({ address, fromBlock: BigInt(from), toBlock: BigInt(to) });
    }
  }

  private reset(): void {
    this.tasks.clear();
    this.slots.clear();
    this.servers.clear();
    this.flags.clear();
    this.block = null;
    this.blockHash = null;
    this.startHash = null;
    this.time = 0;
    this.full = true;
    this.savedAt = 0;
  }

  /** Applies one event. Returns false for an event that changes no record. */
  private apply(log: Log): boolean {
    const source = lower(log.address);
    if (source === this.market.escrow) {
      let event;
      try {
        event = decodeEventLog({ abi: escrowAbi, data: log.data, topics: log.topics });
      } catch {
        return false;
      }
      return this.applyEscrow(event);
    }
    if (source === this.market.registry) {
      let event;
      try {
        event = decodeEventLog({ abi: registryAbi, data: log.data, topics: log.topics });
      } catch {
        return false;
      }
      return this.applyRegistry(event);
    }
    return false;
  }

  private applyEscrow(event: ReturnType<typeof decodeEventLog<typeof escrowAbi>>): boolean {
    // Each record an event touches is noted as changed.
    const slot = (taskId: Hex, executor: Hex) => {
      const id = slotIdOf(hashOf(taskId), lower(executor));
      this.changed.slots.add(id);
      return this.slots.get(id);
    };
    const taskOf = (taskId: Hex) => {
      const id = hashOf(taskId);
      this.changed.tasks.add(id);
      return this.tasks.get(id);
    };
    switch (event.eventName) {
      case 'TaskPosted': {
        const a = event.args;
        const id = hashOf(a.taskId);
        this.changed.tasks.add(id);
        this.tasks.set(id, {
          id,
          customer: lower(a.customer),
          protocolHash: hashOf(a.protocolHash),
          category: a.category,
          reward: a.reward.toString(),
          slots: a.slots,
          claimed: 0,
          submitted: 0,
          payable: 0,
          claimDeadline: Number(a.claimDeadline),
          submitDeadline: Number(a.submitDeadline),
          reviewDeadline: Number(a.reviewDeadline),
          closed: false,
          refunded: false,
          minPaid: a.minPaid,
        });
        return true;
      }
      case 'SlotClaimed': {
        const a = event.args;
        const taskId = hashOf(a.taskId);
        const id = hashOf(a.slotId);
        this.slots.set(id, { id, taskId, executor: lower(a.executor), resultHash: null, rejectionHash: null, status: 'claimed' });
        this.changed.slots.add(id);
        const task = taskOf(a.taskId);
        if (task) task.claimed += 1;
        return true;
      }
      case 'ResultSubmitted': {
        const a = event.args;
        const found = slot(a.taskId, a.executor);
        if (found) {
          found.resultHash = hashOrNull(a.resultHash);
          found.status = 'submitted';
        }
        const task = taskOf(a.taskId);
        if (task) {
          task.submitted += 1;
          task.payable += 1;
        }
        return true;
      }
      case 'ResultRejected': {
        const a = event.args;
        const found = slot(a.taskId, a.executor);
        if (found) {
          found.rejectionHash = hashOrNull(a.reasonHash);
          found.status = 'rejected';
        }
        const task = taskOf(a.taskId);
        if (task) task.payable -= 1;
        return true;
      }
      case 'TaskClosed': {
        const task = taskOf(event.args.taskId);
        if (task) task.closed = true;
        return true;
      }
      case 'PayoutCollected': {
        const found = slot(event.args.taskId, event.args.executor);
        if (found) found.status = 'paid';
        return true;
      }
      case 'Refunded': {
        const task = taskOf(event.args.taskId);
        if (task) task.refunded = true;
        return true;
      }
      default:
        return false;
    }
  }

  private applyRegistry(event: ReturnType<typeof decodeEventLog<typeof registryAbi>>): boolean {
    switch (event.eventName) {
      case 'ServerAnnounced': {
        const server = lower(event.args.server);
        this.serverChanging(server);
        this.servers.set(server, event.args.url);
        return true;
      }
      case 'ServerWithdrawn': {
        const server = lower(event.args.server);
        this.serverChanging(server);
        this.servers.delete(server);
        return true;
      }
      case 'TaskFlagged': {
        const a = event.args;
        const taskId = hashOf(a.taskId);
        const server = lower(a.server);
        if (!this.keepsFlagsOf(server)) return false;
        const id = flagIdOf(taskId, server);
        this.flagChanging(id);
        this.flags.set(id, { id, taskId, server, reason: a.reason, noteHash: hashOrNull(a.noteHash) });
        return true;
      }
      case 'TaskUnflagged': {
        const id = flagIdOf(hashOf(event.args.taskId), lower(event.args.server));
        if (!this.flags.has(id)) return false;
        this.flagChanging(id);
        this.flags.delete(id);
        return true;
      }
      default:
        return false;
    }
  }

  private keepsFlagsOf(server: string): boolean {
    return this.flagsFrom === null || this.flagsFrom.has(server);
  }

  private load(file: string): void {
    let saved: Snapshot;
    try {
      saved = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
    } catch {
      return;
    }
    const same =
      saved.format === 1 &&
      saved.chainId === this.options.chainId &&
      saved.escrow === this.market.escrow &&
      saved.registry === this.market.registry &&
      saved.startBlock === this.startBlock;
    if (!same) return;
    // A copy that passed over the flags of a server whose flags are wanted
    // now lacks them: the chain is read again from the start.
    const held = saved.flagsFrom ?? null;
    if (held !== null && (this.flagsFrom === null || [...this.flagsFrom].some((server) => !held.includes(server)))) {
      this.options.log?.('the copy of the market lacks the flags of a server whose flags are now kept; reading the chain again from the start');
      return;
    }
    this.tasks = new Map(saved.tasks.map((task) => [task.id, task]));
    this.slots = new Map(saved.slots.map((slot) => [slot.id, slot]));
    this.servers = new Map(saved.servers);
    this.flags = new Map(saved.flags.filter((flag) => this.keepsFlagsOf(flag.server)).map((flag) => [flag.id, flag]));
    this.block = saved.block;
    this.blockHash = saved.blockHash;
    this.startHash = saved.startHash ?? null;
    this.time = saved.time;
  }

  private save(file: string): void {
    const snapshot: Snapshot = {
      format: 1,
      chainId: this.options.chainId,
      ...this.market,
      startBlock: this.startBlock,
      startHash: this.startHash,
      block: this.block,
      blockHash: this.blockHash,
      time: this.time,
      tasks: [...this.tasks.values()],
      slots: [...this.slots.values()],
      servers: [...this.servers],
      flags: [...this.flags.values()],
      flagsFrom: this.flagsFrom === null ? null : [...this.flagsFrom],
    };
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(snapshot));
    renameSync(temporary, file);
    this.savedAt = Date.now();
  }
}
