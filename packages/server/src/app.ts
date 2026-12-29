// What an effectors server does, apart from listening on a port: it follows
// the chain, keeps documents, decides what to show, pays fees, and answers the
// API.

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CATEGORIES,
  FLAG_REASONS,
  MAX_DOCUMENT_BYTES,
  checkResultAgainstProtocol,
  encodeDocument,
  flagReasonByCode,
  flagReasonById,
  isAddress,
  isHash,
  normalAddress,
  parseDocument,
  readCollectCall,
  registryCalls,
  serverBaseUrl,
  sha256Hex,
  slotIdOf,
  taskPhase,
  VERDICTS,
  type AnyDocument,
  type DocumentCheck,
  type DocumentView,
  type ExecutorSlots,
  type FlagNote,
  type FlagRecord,
  type FlagView,
  type ProtocolDocument,
  type RejectionNote,
  type ResultManifest,
  type ServerInfo,
  type ServerList,
  type SlotView,
  type Standing,
  type TaskDetail,
  type TaskPage,
  type TaskView,
  type Verdict,
} from '@effectors/protocol';
import { LOCAL_NETWORK } from '@effectors/protocol/node';
import { RELAY_GAS_CAP, type Chain } from './chain.js';
import type { ServerConfig } from './config.js';
import { HttpError, readJson, route, type Reply, type Request, type Route } from './http.js';
import { Library, LibraryError, type DocumentRole } from './library.js';
import { fetchFromServer, retryDelay } from './peers.js';
import { HourlyBudget, RateLimiter, RelayRefused } from './limits.js';
import { shuffled, type Store, type TaskRow } from './store.js';

/** Test USDC handed out per faucet request, in units: 100 USDC. */
export const FAUCET_AMOUNT = 100_000_000n;

/** How long the server remembers a call it was asked to send, in seconds. */
const REPLAY_WINDOW = 3600;

const MAX_PAGE = 100;

/** Other servers asked at once for one hash. */
const PEERS_AT_ONCE = 4;
/** Hashes asked for at once. */
const HASHES_AT_ONCE = 4;
/** Servers outside the trusted ones that `GET /api/servers` gives, picked at random. */
const OTHER_SERVERS_LISTED = 24;
/** Servers outside the trusted ones asked in one round, picked at random. */
const OTHER_PEERS_PER_ROUND = 24;
/** The longest one server may take over one hash, however steadily its bytes trickle in. */
const PEER_TOTAL_MS = 120_000;

/** Runs `work` on each item, at most `width` at a time. */
async function inTurns<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
}

/** The most slots of one executor key the server lists. */
const MAX_SLOTS_PAGE = 200;

/** How long a server about to start waits for an answer from its own address. */
const TWIN_WAIT_MS = 5000;

/** Another server with the same wallet is running: this one must not start. */
export class AlreadyServing extends Error {}

/** A server whose last look at the chain, or the last block it has read, is older than this, in seconds, is not healthy (or three polls, if longer). */
const HEALTHY_READ_SECONDS = 120;

/** How long the health check and the config keep what was learned of the wallets, in seconds... */
const WALLET_LOOK_SECONDS = 300;
/** ...and how long it keeps a look that failed, so that one failed request does not make it unhealthy for long. */
const WALLET_RETRY_SECONDS = 30;

/** A server whose wallets can pay for fewer calls than this at the gas cap is not healthy. */
const LOW_WALLET_CALLS = 100n;

/** Payouts sent in one round, one after another. */
const PAYOUTS_PER_ROUND = 20;

/** What `GET /api/health` answers. */
export type HealthReport = {
  ok: boolean;
  /** What is wrong, in words; empty when nothing is. */
  problems: string[];
  /** Seconds since the last successful look at the chain; null before the first. */
  chainReadSecondsAgo: number | null;
  /** Age of the last block the copy of the chain has read, in seconds; null before the first. */
  chainBlockSecondsAgo: number | null;
  /** How many calls the server's wallets can pay for at the gas cap; null if the network did not answer. */
  walletCalls: number | null;
  /** Users' calls being sent or waiting for a wallet. */
  callsWaiting: number;
  /** Tasks waiting for the operator's decision. */
  heldTasks: number;
  /** Signed payouts this server keeps to send once review is over. */
  payoutsKept: number;
};

export type AppOptions = {
  config: ServerConfig;
  chain: Chain;
  store: Store;
  library: Library;
  /** Seconds since the Unix epoch. */
  now: () => number;
  log: (line: string) => void;
};

export class App {
  readonly serverKey: string;
  private readonly relayLimit: RateLimiter;
  private readonly uploadLimit: RateLimiter;
  private readonly relayBudget: HourlyBudget;
  /** Digest of each call the server was asked to send, and when. */
  private readonly relayed = new Map<string, number>();
  /** Clients with a call on its way: each has one at a time. */
  private readonly relaying = new Set<string>();
  /** The copy being made now, and the one waiting to start after it. */
  private running: Promise<void> = Promise.resolve();
  private queued: Promise<void> | null = null;
  private lastReadMs = 0;
  /** When the last look at the chain succeeded, by the server's clock in seconds. */
  private lastChainRead: number | null = null;
  /** When a request last asked for a look at the chain, whether the look worked or not. */
  private lastLookOnRequest: number | null = null;
  /** The look at the chain a request asked for, while it runs. */
  private lookingOnRequest: Promise<void> | null = null;
  /** The last block the copy of the chain has read. */
  private chainBlock: number | null = null;
  /** Block time of that block, in seconds. */
  private chainTime: number | null = null;
  /** The answer to `GET /api/servers`, made once for each copy of the registry. */
  private serverList: ServerList | null = null;
  /** What the wallets hold and can pay for, as last asked: kept for five minutes, or half a minute when the look failed. */
  private walletLook: { at: number; balance: Promise<bigint>; calls: Promise<bigint>; failed: boolean } | null = null;
  /** The round of payouts being sent, and whether another is wanted after it. */
  private payingOut: Promise<void> | null = null;
  private payAgain = false;
  /** Off until the server is ready to send, and again once it closes: nothing may use the wallet's nonces then. */
  private payoutsOn = false;

  constructor(private readonly options: AppOptions) {
    this.serverKey = options.chain.serverKey;
    this.relayLimit = new RateLimiter(options.config.limits.relay);
    this.uploadLimit = new RateLimiter(options.config.limits.upload);
    this.relayBudget = new HourlyBudget(options.config.limits.relayCallsPerHour);
  }

  private get store(): Store {
    return this.options.store;
  }

  private get library(): Library {
    return this.options.library;
  }

  // --- following the chain

  /**
   * Brings the copy of both contracts up to date and decides about what
   * changed. Only what changed is taken in: anyone can add to the market, as
   * much as they pay fees for, and this runs after every call the server
   * sends. The copy made by the returned promise is no older than the call. Calls
   * that arrive while a copy is being made or waited for share the next one,
   * and looks at the chain are kept apart in time, so a stream of requests
   * that each want a look costs no more than a steady trickle of them.
   */
  refresh(): Promise<void> {
    if (this.queued) return this.queued;
    const flagKey = (flag: FlagRecord) => `${flag.id}:${flag.reason}`;
    const run = async () => {
      const wait = this.lastReadMs + this.options.config.limits.chainReadSpacingMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      // From here on the copy may miss what a new caller wants to see.
      this.queued = null;
      this.lastReadMs = Date.now();
      const asOf = this.options.now();
      const state = await this.options.chain.readChanges();
      let fresh: string[];
      let changed: string[];
      try {
        this.library.noteFlagged(state.flags);
        fresh = this.store.applyEscrow(state.escrow, this.options.now(), this.options.log);
        if (state.full) {
          const before = new Map(this.store.flags().map((flag) => [flagKey(flag), flag.taskId]));
          this.store.applyRegistry(state);
          const after = new Map(this.store.flags().map((flag) => [flagKey(flag), flag.taskId]));
          changed = [...before, ...after].filter(([key]) => before.has(key) !== after.has(key)).map(([, task]) => task);
        } else {
          this.store.applyRegistry(state);
          changed = [...state.flags, ...state.flagsGone].map((flag) => flag.taskId);
        }
      } catch (error) {
        // Some of the changes may be missing here: the next look takes in the whole copy.
        this.options.chain.resendAll();
        throw error;
      }
      if (state.full || state.servers.length > 0 || state.serversGone.length > 0) this.serverList = null;
      // Results open by the chain's clock as the copy has it, not by this server's.
      this.library.chainRead(Math.min(asOf, state.time));
      // What a trusted server's flag makes a takedown reach goes to the log there.
      this.library.rejudge([...fresh, ...changed]);
      this.lastChainRead = this.options.now();
      this.chainBlock = state.block;
      this.chainTime = state.block === null ? null : state.time;
      // A task the copy now shows closed may have payouts to send: they go out now, not at the next round.
      void this.sendPayouts();
    };
    const next = this.running.then(run, run);
    this.queued = next;
    this.running = next.catch(() => undefined);
    return next;
  }

  /**
   * Reads the chain until the copy holds `block`, so that a call this server
   * sent shows at once and not at the next scheduled look, which can be minutes
   * away. The copy stays a few blocks behind the head, so one look straight
   * after the call is not enough. Gives up after `withinMs`, quietly: the call
   * is on chain either way, and the next look will find it.
   */
  async catchUpTo(block: number, withinMs = 15_000): Promise<void> {
    const until = Date.now() + withinMs;
    try {
      while ((this.chainBlock ?? -1) < block && Date.now() < until) {
        await this.refresh();
        if ((this.chainBlock ?? -1) < block) await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } catch {
      // The scheduled look reports a chain it cannot read.
    }
  }

  /**
   * A look at the chain that a request from anyone asks for: for a task or a
   * file this server does not know yet, which may be newer than its copy. Made
   * only when the copy is older than `lookOnRequestSeconds`, so that asking
   * for tasks that do not exist cannot spend the endpoint's quota.
   */
  private lookOnRequest(): Promise<void> {
    // A request that comes while such a look runs waits for it: what it asks for may be in it.
    if (this.lookingOnRequest !== null) return this.lookingOnRequest;
    const fresh = this.options.config.limits.lookOnRequestSeconds;
    const now = this.options.now();
    // A look that failed counts too: while the endpoint is down, requests must not ask it again and again.
    const last = Math.max(this.lastChainRead ?? -Infinity, this.lastLookOnRequest ?? -Infinity);
    if (now - last < fresh) return Promise.resolve();
    this.lastLookOnRequest = now;
    const look = this.refresh().then(
      () => undefined,
      (error: unknown) => {
        // The request is answered from the copy as it is; the scheduled look and the health check report the chain.
        this.options.log(`a look at the chain a request asked for failed: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    this.lookingOnRequest = look.finally(() => {
      this.lookingOnRequest = null;
    });
    return this.lookingOnRequest;
  }

  /**
   * Asks the other servers of the market for what this one lacks. Returns how
   * many hashes it got.
   *
   * Anyone can add servers to the registry, as many as they pay fees for, and
   * any of them can hang or trickle. So the servers this one trusts are asked
   * first, then a few others picked at random each round; for each hash a
   * few are asked at once, the next one when one of them is done, and all of
   * them together get a fixed time. A server that hangs holds one of those
   * places until that time is up, never the round. The hashes due longest,
   * the ones never asked for first, go first, so hashes nobody had last time
   * wait behind new ones; a stream of new hashes nobody has still takes the
   * places of later ones.
   */
  async fetchMissing(limit = 20): Promise<number> {
    // Short of disk space: nothing fetched could be kept.
    if (this.library.shortOfRoom()) return 0;
    const trusted = this.options.config.trustedServers
      .filter((key) => key !== this.serverKey)
      .flatMap((key) => this.store.server(key) ?? []);
    const others = this.store.randomServers(OTHER_PEERS_PER_ROUND, new Set([this.serverKey, ...trusted.map((server) => server.key)]));
    if (trusted.length === 0 && others.length === 0) return 0;

    const now = this.options.now();
    const due = this.library
      .missing()
      .map((hash) => ({ hash, state: this.store.fetchState(hash) }))
      .filter(({ state }) => state === null || state.nextTry <= now)
      .sort((a, b) => (a.state?.nextTry ?? -1) - (b.state?.nextTry ?? -1))
      .slice(0, limit);

    let fetched = 0;
    await inTurns(due, HASHES_AT_ONCE, async ({ hash, state }) => {
      if (await this.fetchHash(hash, [...shuffled(trusted), ...shuffled(others)])) fetched += 1;
      else if (this.store.badDocument(hash) === null) {
        this.store.recordFetchFailure(hash, this.options.now() + retryDelay(state?.tries ?? 0));
      }
    });
    return fetched;
  }

  /** Asks `peers` for one hash, in order, a few at a time, until one gives it or the time for it is up. */
  private async fetchHash(hash: string, peers: { url: string }[]): Promise<boolean> {
    const { peerIdleMs, peerHashMs } = this.options.config.limits;
    const until = Date.now() + peerHashMs;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), peerHashMs);
    let next = 0;
    let got = false;
    // A document that turned out invalid is settled, whoever sent it.
    const settled = () => stop.signal.aborted || got || this.store.badDocument(hash) !== null;
    const ask = async (): Promise<void> => {
      while (!settled() && next < peers.length) {
        const peer = peers[next++]!;
        const answer = await fetchFromServer(peer.url, hash, {
          allowPrivate: this.options.config.allowPrivatePeers,
          idleMs: peerIdleMs,
          totalMs: Math.max(1, Math.min(PEER_TOTAL_MS, until - Date.now())),
          signal: stop.signal,
        });
        if (answer === null) continue;
        const { body, length } = answer;
        try {
          if (settled()) continue;
          // With the length the server announced, bytes too long to be a
          // document go to the files, or are turned away, before any is read.
          await this.library.take(hash, body, length);
          if (this.library.hasBytes(hash)) got = true;
        } catch {
          // Whatever went wrong, it went wrong with this server: a refusal,
          // a dropped connection, wrong bytes. The next one may do better.
        } finally {
          body.destroy();
        }
      }
      // The others are cut off: what they would send is no longer needed.
      if (settled()) stop.abort();
    };
    try {
      await Promise.all(Array.from({ length: Math.min(PEERS_AT_ONCE, peers.length) }, ask));
    } finally {
      clearTimeout(timer);
    }
    return got;
  }

  /**
   * Sends the payouts that can go out: an executor's signed call to collect
   * the reward, given when the result was handed in, sent once the task is
   * closed or its review is over. A payout that fails is tried again later,
   * less and less often; one whose slot was paid, by this server or by anyone
   * else, or rejected, is forgotten. Each call is tried before it is sent, so
   * one the contract would refuse costs no fee. One round runs at a time; a
   * round asked for meanwhile runs after it.
   */
  sendPayouts(): Promise<void> {
    if (!this.payoutsOn) return Promise.resolve();
    if (this.payingOut !== null) {
      this.payAgain = true;
      return this.payingOut;
    }
    const round = async () => {
      do {
        this.payAgain = false;
        await this.payoutRound();
      } while (this.payAgain && this.payoutsOn);
    };
    this.payingOut = round()
      .catch((error: unknown) => this.options.log(`sending payouts failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        this.payingOut = null;
      });
    return this.payingOut;
  }

  private async payoutRound(): Promise<void> {
    this.store.dropSettledPayouts();
    const now = this.options.now();
    // The contract goes by the chain's clock: a deadline is taken as passed only once it has by this one too.
    const due = this.store.payoutsDue(now - this.options.config.clockMargin, now, PAYOUTS_PER_ROUND);
    for (const payout of due) {
      // What the server pays for in an hour covers these calls too; the rest wait for the next round.
      if (!this.payoutsOn || this.relayBudget.waitSeconds() > 0) return;
      try {
        const sent = await this.options.chain.relay(payout.data, () => this.relayBudget.charge());
        this.options.log(`sent a payout in ${sent.hash}`);
        await this.catchUpTo(sent.block);
      } catch (error) {
        // Refused, or not sent: the copy says at the next round whether the slot was paid or rejected meanwhile.
        // A call that went out and was not confirmed may still land: sent again soon, from another wallet, one
        // of the two would fail on chain at the server's cost, so it waits an hour.
        const unconfirmed = error instanceof RelayRefused && error.status === 504;
        this.store.payoutFailed(payout.slotId, this.options.now() + (unconfirmed ? 3600 : retryDelay(payout.tries + 1)));
        this.options.log(`a payout was not sent: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.store.dropSettledPayouts();
  }

  /** Lets payouts go out: once the server has made sure it is the only one with its wallet. */
  startPayouts(): void {
    this.payoutsOn = true;
  }

  /** Sends no more payouts, and waits for the one being sent, if one is. */
  async stopPayouts(): Promise<void> {
    this.payoutsOn = false;
    while (this.payingOut !== null) await this.payingOut;
  }

  /** Puts this server in the registry under its public URL, if it has one and is not there yet. */
  /** The addresses already asked whether a server with this wallet answers there. */
  private askedForTwin = new Set<string>();

  /**
   * Throws `AlreadyServing` when a server with this wallet already answers at
   * the address the registry gives for it, or at the one this server is about
   * to announce. Two servers with one wallet would send calls with the same
   * nonces, and the chain would take only one of each pair. Asked before this
   * server listens, so an answer is never its own; an address that does not
   * answer is no reason to stay down.
   */
  async refuseTwin(): Promise<void> {
    const listed = this.store.server(this.serverKey)?.url;
    const { network, market } = this.options.chain;
    for (const announced of [listed, this.options.config.publicUrl]) {
      const base = announced ? serverBaseUrl(announced) : null;
      if (base === null || this.askedForTwin.has(base.href)) continue;
      this.askedForTwin.add(base.href);
      const answer = (await fetch(new URL('api/config', base), { signal: AbortSignal.timeout(TWIN_WAIT_MS) })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null)) as Partial<ServerInfo> | null;
      if (
        answer?.serverKey === this.serverKey &&
        answer.network === network &&
        answer.market?.registry?.toLowerCase() === market.registry.toLowerCase()
      ) {
        throw new AlreadyServing(
          `A server with this wallet (${this.serverKey}) already runs at ${base.href}. Two servers with one wallet ` +
            'would send calls with the same nonces: stop that one first, or give this one a wallet of its own',
        );
      }
    }
  }

  async announce(): Promise<void> {
    const { publicUrl } = this.options.config;
    if (publicUrl === null) return;
    const listed = this.store.server(this.serverKey);
    if (listed?.url === publicUrl) return;
    this.options.log(`announcing ${publicUrl} in the registry...`);
    await this.catchUpTo((await this.options.chain.send(registryCalls.announce(publicUrl))).block);
  }

  /**
   * This server and the ones it trusts, then a few others picked at random.
   * Anyone can add as many servers as they pay fees for, so the answer is
   * made once for each copy of the registry, holds no more than a few of
   * them, and puts none ahead by its key or by when it was added.
   */
  private listServers(): ServerList {
    const trusted = this.trusted();
    const first = [...trusted].flatMap((key) => this.store.server(key) ?? []);
    const others = this.store.randomServers(OTHER_SERVERS_LISTED, trusted);
    // Anyone can write anything into the registry. Only what is a server's
    // address is passed on, so no other text reaches a page through here.
    const servers = [...first, ...others].flatMap((server) => {
      const url = serverBaseUrl(server.url);
      return url === null ? [] : [{ key: server.key, url: url.href, self: server.key === this.serverKey, trusted: trusted.has(server.key) }];
    });
    return { servers, total: this.store.serverCount() };
  }

  /** Housekeeping between requests. */
  sweep(): void {
    this.relayLimit.sweep();
    this.uploadLimit.sweep();
    const cutoff = this.options.now() - REPLAY_WINDOW;
    for (const [digest, at] of this.relayed) {
      if (at < cutoff) this.relayed.delete(digest);
    }
  }

  // --- views

  private taskView(task: TaskRow, full: boolean): TaskView {
    const shown = full || task.verdict === 'listed';
    return {
      ...task,
      // The title comes from a document this server may not be showing.
      title: shown ? task.title : null,
      phase: taskPhase(task, this.options.now()),
      flags: this.store.flagsOf(task.id).length,
    };
  }

  private documentView<T extends AnyDocument>(hash: string | null, role: DocumentRole, full: boolean): DocumentView<T> {
    if (hash === null) return { state: 'none' };
    return { hash, ...this.library.stateFor<T>(hash, role, full) };
  }

  /** Everything the server knows about a task. `full` shows the operator what is hidden from everyone else. */
  taskDetail(id: string, full = false): TaskDetail | null {
    const task = this.store.task(id);
    if (!task) return null;
    const protocol = this.documentView<ProtocolDocument>(task.protocolHash, { kind: 'protocol', task }, full);

    const slots = this.store.slotsOf(id).map((slot): SlotView => {
      // A hash copied from another slot leads to a manifest that names its real
      // author: the library reports it as invalid for this slot.
      const result = this.documentView<ResultManifest>(slot.resultHash, { kind: 'result', task, slot }, full);
      return {
        ...slot,
        result,
        resultProblems:
          protocol.state === 'public' && result.state === 'public'
            ? checkResultAgainstProtocol(protocol.document, result.document)
            : [],
        rejection: this.documentView<RejectionNote>(slot.rejectionHash, { kind: 'rejection', task, slot }, full),
        payoutArranged: this.store.hasPayout(slot.id),
      };
    });

    const trusted = this.trusted();
    const flags = this.store.flagsOf(id).map((flag): FlagView => {
      const reason = flagReasonByCode(flag.reason);
      return {
        ...flag,
        reasonId: reason?.id ?? null,
        reasonTitle: reason?.title ?? null,
        trusted: trusted.has(flag.server),
        note: this.documentView<FlagNote>(flag.noteHash, { kind: 'flag-note', flag }, full),
      };
    });

    const listed = [
      ...(protocol.state === 'public' ? [protocol.hash] : []),
      ...slots.flatMap((slot) => (slot.result.state === 'public' ? [slot.result.hash] : [])),
    ].flatMap((document) => this.store.filesOf(document).map((file) => file.hash));
    const storedFiles = [...new Set(listed)].filter((hash) => this.library.hasBytes(hash));

    return { task: this.taskView(task, full), protocol, slots, flags, storedFiles };
  }

  trusted(): Set<string> {
    return new Set([this.serverKey, ...this.options.config.trustedServers]);
  }

  // --- the operator's decisions

  private taskOrThrow(id: string): TaskRow {
    const task = isHash(id) ? this.store.task(id) : null;
    if (!task) throw new HttpError(404, 'No such task');
    return task;
  }

  private inRegistry(): boolean {
    return this.store.server(this.serverKey) !== null;
  }

  approve(taskId: string): void {
    this.taskOrThrow(taskId);
    this.store.setDecision(taskId, 'approve', this.options.now());
    this.library.rejudge([taskId]);
  }

  /**
   * Takes a task down here. With `publish` the server also flags it in the
   * registry, for other servers to see. Returns whether the flag was
   * published, and the other tasks that hold what the takedown now covers.
   */
  async hide(taskId: string, reasonId: string, text: string | null, publish: boolean): Promise<{ published: boolean; sharing: string[] }> {
    this.taskOrThrow(taskId);
    const reason = flagReasonById(reasonId);
    if (!reason) throw new HttpError(400, `Unknown reason. Known: ${FLAG_REASONS.map((r) => r.id).join(', ')}`);
    this.store.setDecision(taskId, 'hide', this.options.now());
    const sharing = this.library.rejudge([taskId]);
    if (!publish || !this.inRegistry()) return { published: false, sharing };

    let noteHash: string | null = null;
    if (text !== null) {
      const parsed = parseDocument(
        encodeDocument({ schema: 'effectors.flag-note/1', taskId, reason: reason.id, text } as FlagNote),
      );
      if (!parsed.ok) throw new HttpError(400, `The note is not valid: ${parsed.problems.join('; ')}`);
      const body = encodeDocument(parsed.document);
      const hash = await sha256Hex(body);
      this.store.putDocument({ hash, schema: 'effectors.flag-note/1', body }, [], this.options.now());
      noteHash = hash;
    }
    await this.catchUpTo((await this.options.chain.send(registryCalls.flagTask(taskId, reason.code, noteHash))).block);
    return { published: true, sharing };
  }

  /** Withdraws the operator's decision about a task, and this server's flag on it. */
  async restore(taskId: string): Promise<void> {
    this.taskOrThrow(taskId);
    this.store.setDecision(taskId, null, this.options.now());
    if (this.store.flagsOf(taskId).some((flag) => flag.server === this.serverKey)) {
      await this.catchUpTo((await this.options.chain.send(registryCalls.unflagTask(taskId))).block);
    }
    this.library.rejudge([taskId]);
  }

  // --- the API

  private limited(limiter: RateLimiter, client: string): void {
    const taken = limiter.take(client);
    if (!taken.ok) {
      throw new HttpError(429, `Too many requests. Try again in ${taken.retryAfter} s`, {
        'retry-after': String(taken.retryAfter),
      });
    }
  }

  private operatorOnly(request: Request): void {
    const token = this.options.config.operatorToken;
    if (token === null) throw new HttpError(404, 'The operator endpoints are turned off on this server');
    const given = Buffer.from(request.bearer ?? '');
    const wanted = Buffer.from(token);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new HttpError(401, 'The operator token is missing or wrong');
  }

  private listTasks(request: Request, full: boolean): Reply {
    const { query } = request;
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(query.get('limit') ?? 50)) || 50));
    const customerText = query.get('customer');
    const customer = customerText === null ? null : normalAddress(customerText);
    if (customerText !== null && customer === null) throw new HttpError(400, "'customer' must be a customer key: an address");
    const categoryText = query.get('category');
    const category = categoryText === null ? undefined : Number(categoryText);
    if (category !== undefined && !Number.isInteger(category)) throw new HttpError(400, "'category' must be a category code");

    let verdicts: Verdict[] = ['listed'];
    const verdict = query.get('verdict');
    if (full || customer !== null) {
      // A customer may ask what became of their own tasks; the operator sees everything.
      verdicts = verdict === null ? [...VERDICTS] : VERDICTS.filter((v) => v === verdict);
      if (verdicts.length === 0) throw new HttpError(400, `'verdict' must be one of: ${VERDICTS.join(', ')}`);
    }

    let before: { firstSeen: number; id: string } | undefined;
    const cursor = query.get('before');
    if (cursor !== null) {
      const [seen, id] = cursor.split(':');
      if (!seen || !/^\d+$/.test(seen) || !isHash(id)) throw new HttpError(400, "'before' must be a cursor from an earlier page");
      before = { firstSeen: Number(seen), id };
    }

    const phase = query.get('phase');
    if (phase !== null && phase !== 'open') throw new HttpError(400, "'phase' can only be 'open'");

    const rows = this.store.tasks({
      verdicts,
      category,
      customer: customer ?? undefined,
      before,
      limit,
      openAt: phase === 'open' ? this.options.now() : undefined,
    });
    const last = rows.at(-1);
    const page: TaskPage = {
      tasks: rows.map((task) => this.taskView(task, full)),
      next: rows.length === limit && last ? `${last.firstSeen}:${last.id}` : null,
    };
    return { json: page };
  }

  private blob(hash: string): Reply {
    if (!isHash(hash)) throw new HttpError(400, 'A blob is addressed by 64 lowercase hex characters');
    const access = this.library.access(hash);
    if (access === 'sealed') throw new HttpError(403, 'This result is sealed until submission for its task is over');
    if (access === 'hidden') throw new HttpError(404, 'This server has nothing to show at this hash');

    // Bytes that came from strangers are only ever offered as a download,
    // never as something a browser would render or run on this origin.
    const headers = {
      'content-disposition': 'attachment',
      'content-security-policy': "sandbox; default-src 'none'",
      'cache-control': 'private, max-age=300',
    };
    const found = this.library.open(hash);
    if (found === null) throw new HttpError(404, 'This server does not have the bytes for this hash');
    if ('bytes' in found) return { bytes: found.bytes, headers: { ...headers, 'content-type': 'application/json' } };
    return {
      stream: found.stream,
      headers: { ...headers, 'content-type': 'application/octet-stream', 'content-length': String(found.size) },
    };
  }

  private async upload(request: Request): Promise<Reply> {
    const hash = request.params['hash']!;
    if (!isHash(hash)) throw new HttpError(400, 'A blob is addressed by 64 lowercase hex characters');
    this.limited(this.uploadLimit, request.client);
    const length = Number(request.raw.headers['content-length']);
    const take = () => this.library.take(hash, request.raw, Number.isFinite(length) ? length : undefined);
    try {
      let stored: boolean;
      try {
        stored = await take();
      } catch (error) {
        if (!(error instanceof LibraryError) || error.status !== 404) throw error;
        // The transaction that points at this hash may be newer than the last look at the chain.
        await this.lookOnRequest();
        stored = await take();
      }
      return { status: stored ? 201 : 200, json: { hash, stored } };
    } catch (error) {
      if (error instanceof LibraryError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  private async checkDocument(request: Request): Promise<Reply> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request.raw as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_DOCUMENT_BYTES) throw new HttpError(413, `A document is at most ${MAX_DOCUMENT_BYTES} bytes`);
      chunks.push(chunk);
    }
    const body = new Uint8Array(Buffer.concat(chunks));
    const parsed = parseDocument(body);
    const check: DocumentCheck = parsed.ok
      ? { ok: true, hash: await sha256Hex(body), schema: parsed.document.schema }
      : { ok: false, problems: parsed.problems };
    return { json: check };
  }

  private async relay(request: Request): Promise<Reply> {
    const { limits } = this.options.config;
    // A call arrives as 0x-hex inside JSON: two characters per byte.
    const body = await readJson(request.raw, limits.maxCallBytes * 2 + 1024);
    const raw = body['data'];
    if (typeof raw !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(raw)) {
      throw new HttpError(400, "Field 'data' must be a contract call as 0x-hex");
    }
    if (raw.length > limits.maxCallBytes * 2 + 2) throw new HttpError(413, `A call is at most ${limits.maxCallBytes} bytes`);
    const data = raw.toLowerCase();
    if (this.relaying.has(request.client)) throw new HttpError(429, 'A call of yours is on its way. Wait for it before sending another', { 'retry-after': '5' });
    // Before the client's own allowance is touched: a call turned away here costs it nothing.
    const wait = this.relayBudget.waitSeconds();
    if (wait > 0) {
      throw new HttpError(
        503,
        `This server has sent as many calls as it pays for in an hour. Try again in ${Math.ceil(wait / 60)} min, or send the call yourself`,
        { 'retry-after': String(wait) },
      );
    }
    this.limited(this.relayLimit, request.client);

    // A signed action lands once at most. Sending the same call again would
    // only keep the wallet busy, so a repeat is turned away at the door,
    // whether the first try went through or not.
    const digest = createHash('sha256').update(data).digest('hex');
    if (this.relayed.has(digest)) throw new HttpError(409, 'This call was sent here before. Sign a new one to try again');
    this.relayed.set(digest, this.options.now());
    this.relaying.add(request.client);
    let out = false;
    try {
      const started = Date.now();
      const sent = await this.options.chain.relay(data, () => {
        out = true;
        this.relayBudget.charge();
      });
      this.options.log(`sent ${sent.hash} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      // Answered once this server's copy shows the call, so that whoever sent
      // it sees its effect at the next read.
      await this.catchUpTo(sent.block);
      return { json: { txHash: sent.hash } };
    } catch (error) {
      // A call that went out may still land, and the contract's refusal is
      // settled. Anything else that stopped it before it was sent (a busy
      // wallet, an endpoint that did not answer) is the server's own trouble:
      // the same signed call may come back later, and signing again gives
      // the same bytes.
      const settled = error instanceof RelayRefused && !error.retry;
      if (!out && !settled) this.relayed.delete(digest);
      if (!(error instanceof RelayRefused)) throw error;
      throw new HttpError(error.status, error.message);
    } finally {
      this.relaying.delete(request.client);
    }
  }

  /**
   * Takes an executor's signed call to collect the reward of a handed-in
   * result, to send once review is over. Nothing is sent now. The signature is
   * checked here, so only the key itself can arrange or replace the payout of
   * its slot, and the slot must be one the copy of the chain shows handed in:
   * the server keeps no more payouts than there are such slots.
   */
  private async arrangePayout(request: Request): Promise<Reply> {
    const { limits } = this.options.config;
    const body = await readJson(request.raw, limits.maxCallBytes * 2 + 1024);
    const raw = body['data'];
    if (typeof raw !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(raw)) {
      throw new HttpError(400, "Field 'data' must be a contract call as 0x-hex");
    }
    if (raw.length > limits.maxCallBytes * 2 + 2) throw new HttpError(413, `A call is at most ${limits.maxCallBytes} bytes`);
    this.limited(this.uploadLimit, request.client);
    const data = raw.toLowerCase();
    const call = await readCollectCall(this.options.chain.market, data);
    if ('problem' in call) throw new HttpError(422, call.problem);

    const slotId = slotIdOf(call.taskId, call.executor);
    let slot = this.store.slot(slotId);
    // The result may have been handed in after the last look at the chain.
    if (slot?.status !== 'submitted') {
      await this.lookOnRequest();
      slot = this.store.slot(slotId);
    }
    if (slot === null) throw new HttpError(404, 'This server sees no place of this key in this task');
    if (slot.status !== 'submitted') {
      const why = { claimed: 'no result is handed in for it yet', rejected: 'its result was rejected', paid: 'its reward is paid already' };
      throw new HttpError(409, `This place cannot be paid by this server: ${why[slot.status as keyof typeof why] ?? slot.status}`);
    }
    this.store.putPayout(slotId, data, this.options.now());
    this.options.log(`keeping a payout for slot ${slotId}`);
    // Review may be over already.
    void this.sendPayouts();
    return { json: { arranged: true } };
  }

  private async faucet(request: Request): Promise<Reply> {
    if (!this.options.config.faucet) throw new HttpError(404, 'This server has no faucet');
    const { address } = await readJson(request.raw, 4096);
    if (typeof address !== 'string' || normalAddress(address) === null) throw new HttpError(400, "Field 'address' must be an address");
    this.limited(this.relayLimit, request.client);
    try {
      const txHash = await this.options.chain.faucet(address, FAUCET_AMOUNT);
      return { json: { txHash, amount: FAUCET_AMOUNT.toString() } };
    } catch (error) {
      if (error instanceof RelayRefused) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  private async config(): Promise<Reply> {
    const { config, chain } = this.options;
    const info: ServerInfo = {
      time: this.options.now(),
      network: chain.network,
      market: chain.market,
      serverKey: this.serverKey,
      publicUrl: config.publicUrl,
      listing: config.policy,
      faucet: config.faucet,
      faucetAmount: FAUCET_AMOUNT.toString(),
      fees: { waiting: chain.busy, serverBalance: (await this.wallets().balance).toString() },
      limits: {
        documentBytes: MAX_DOCUMENT_BYTES,
        fileBytes: config.limits.maxFileBytes,
        documentFilesBytes: config.limits.maxDocumentFilesBytes,
      },
      categories: CATEGORIES,
      flagReasons: FLAG_REASONS,
    };
    return { json: info };
  }

  /**
   * What the wallets hold together and how many calls that pays for at the gas
   * cap. The wallets are looked at no more than once in five minutes, whoever
   * asks, for the health or for the config: anyone may ask for either, and each
   * look costs requests to the endpoint, one for each wallet, while a hundred
   * calls' worth of ETH does not go in minutes.
   */
  private wallets(): { balance: Promise<bigint>; calls: Promise<bigint> } {
    const { chain } = this.options;
    const now = this.options.now();
    const keep = this.walletLook?.failed ? WALLET_RETRY_SECONDS : WALLET_LOOK_SECONDS;
    if (this.walletLook === null || now - this.walletLook.at >= keep) {
      // Requests that come while the wallets are being looked at share the one look.
      const balance = chain.balance();
      const calls = Promise.all([balance, chain.gasPrice()]).then(([held, price]) => held / ((price > 0n ? price : 1n) * RELAY_GAS_CAP));
      const entry = { at: now, balance, calls, failed: false };
      this.walletLook = entry;
      // A failed look is kept half a minute, so that a failing endpoint is not asked more often.
      calls.catch(() => {
        entry.failed = true;
      });
    }
    return this.walletLook;
  }

  /**
   * Whether the server can do its work, for a monitor to watch: it answers 503
   * when its copy of the chain is stale or its wallets are running out of ETH.
   * Docker asks every half a minute; the wallets are looked at no more than
   * once in five minutes.
   */
  private async health(): Promise<Reply> {
    const { chain, config } = this.options;
    const now = this.options.now();
    const problems: string[] = [];

    // Three scheduled looks in a row have failed, and at least two minutes passed.
    const stale = Math.max(HEALTHY_READ_SECONDS, 3 * config.pollSeconds);
    const readAgo = this.lastChainRead === null ? null : now - this.lastChainRead;
    if (readAgo === null) problems.push('the server has not read the chain yet');
    else if (readAgo > stale) problems.push(`the last successful look at the chain was ${readAgo} seconds ago`);

    // A look that takes longer than the chain takes to grow by as much succeeds and still leaves the copy behind.
    // The local network makes blocks only when there are calls, so an old last block means nothing there.
    const blockAgo = this.chainTime === null ? null : Math.max(0, now - this.chainTime);
    if (chain.network !== LOCAL_NETWORK.name && readAgo !== null && readAgo <= stale && blockAgo !== null && blockAgo > stale) {
      problems.push(`the copy of the chain is ${blockAgo} seconds behind, though the last look at the chain succeeded`);
    }

    if (this.library.shortOfRoom()) {
      problems.push(
        'the disk is short of the space kept free for following the chain, so the server takes in no document or file; ' +
          'take tasks down and run `npm run operator -- purge`, or give the server more disk',
      );
    }

    let calls: bigint | null = null;
    try {
      calls = await this.wallets().calls;
      if (calls < LOW_WALLET_CALLS) {
        problems.push(`the wallets can pay for ${calls} more calls at the gas cap; send ETH to ${this.serverKey}`);
      }
    } catch (error) {
      problems.push(`the network endpoint did not answer: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }

    const report: HealthReport = {
      ok: problems.length === 0,
      problems,
      chainReadSecondsAgo: readAgo,
      chainBlockSecondsAgo: blockAgo,
      walletCalls: calls === null ? null : Number(calls),
      callsWaiting: chain.busy,
      heldTasks: this.store.countTasks('held'),
      payoutsKept: this.store.countPayouts(),
    };
    return { status: report.ok ? 200 : 503, json: report };
  }

  routes(): Route[] {
    const detail = async (request: Request, full: boolean): Promise<Reply> => {
      const id = request.params['id']!;
      if (!isHash(id)) throw new HttpError(404, 'No such task');
      let found = this.taskDetail(id, full);
      if (!found) {
        // A task posted a moment ago may be newer than the last look at the chain.
        await this.lookOnRequest();
        found = this.taskDetail(id, full);
      }
      if (!found) throw new HttpError(404, 'No such task');
      return { json: found };
    };

    return [
      route('GET', '/api/config', () => this.config()),
      route('GET', '/api/health', () => this.health()),
      route('GET', '/api/tasks', (request) => this.listTasks(request, false)),
      route('GET', '/api/tasks/:id', (request) => detail(request, false)),
      route('GET', '/api/keys/:key', (request) => {
        const key = request.params['key']!;
        if (!isAddress(key)) throw new HttpError(400, 'A key is an address: 0x and 40 lowercase hex characters');
        const standing: Standing = { key, ...this.store.standing(key) };
        return { json: standing };
      }),
      route('GET', '/api/keys/:key/slots', (request) => {
        const key = request.params['key']!;
        if (!isAddress(key)) throw new HttpError(400, 'A key is an address: 0x and 40 lowercase hex characters');
        // What a key holds is on chain for anyone to read. The title still
        // comes only with a task this server shows.
        const found = this.store.slotsOfExecutor(key, MAX_SLOTS_PAGE + 1);
        const held: ExecutorSlots = {
          slots: found
            .slice(0, MAX_SLOTS_PAGE)
            .map(({ slot, task }) => ({ slot, task: this.taskView(task, false), payoutArranged: this.store.hasPayout(slot.id) })),
          more: found.length > MAX_SLOTS_PAGE,
        };
        return { json: held };
      }),
      route('GET', '/api/servers', () => ({ json: (this.serverList ??= this.listServers()) })),
      route('GET', '/api/blobs/:hash', (request) => this.blob(request.params['hash']!)),
      route('PUT', '/api/blobs/:hash', (request) => this.upload(request)),
      route('POST', '/api/documents/check', (request) => this.checkDocument(request)),
      route('POST', '/api/relay', (request) => this.relay(request)),
      route('POST', '/api/payouts', (request) => this.arrangePayout(request)),
      route('POST', '/api/faucet', (request) => this.faucet(request)),

      route('GET', '/api/operator/tasks', (request) => {
        this.operatorOnly(request);
        return this.listTasks(request, true);
      }),
      route('GET', '/api/operator/tasks/:id', (request) => {
        this.operatorOnly(request);
        return detail(request, true);
      }),
      route('POST', '/api/operator/tasks/:id/approve', (request) => {
        this.operatorOnly(request);
        this.approve(request.params['id']!);
        return detail(request, true);
      }),
      route('POST', '/api/operator/purge', async (request) => {
        this.operatorOnly(request);
        return { json: await this.library.purge() };
      }),
      route('POST', '/api/operator/tasks/:id/hide', async (request) => {
        this.operatorOnly(request);
        const body = await readJson(request.raw, 16 * 1024);
        const { reason, text = null, publish = true } = body;
        if (typeof reason !== 'string') throw new HttpError(400, "Field 'reason' must be a flag reason id");
        if (text !== null && typeof text !== 'string') throw new HttpError(400, "Field 'text' must be a string");
        if (typeof publish !== 'boolean') throw new HttpError(400, "Field 'publish' must be true or false");
        const { published, sharing } = await this.hide(request.params['id']!, reason, text, publish);
        return { json: { ...this.taskDetail(request.params['id']!, true), published, sharing } };
      }),
      route('POST', '/api/operator/tasks/:id/restore', async (request) => {
        this.operatorOnly(request);
        await this.restore(request.params['id']!);
        return detail(request, true);
      }),
      // The address this request comes from and what its rate limits count it
      // under. Asked from outside, it shows whether the server tells visitors
      // apart or sees its proxy for everyone.
      route('GET', '/api/operator/address', (request) => {
        this.operatorOnly(request);
        return { json: { address: request.address, countedAs: request.client } };
      }),
    ];
  }
}
