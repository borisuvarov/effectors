// What a customer agent can do on the market, independent of how it is asked
// to: post a task, read what executors hand in, reject, accept, take a refund,
// and give a server ETH for the fees it pays and USDC for whoever runs it.
//
// The agent trusts its own key and its own reading of the chain. The server is
// a convenience: it sends the calls the agent signs and pays their fees, keeps
// documents and files, and says what it shows. It cannot change a call the
// agent signed. Every document and file that comes from the server is checked
// against the hash the chain holds before the agent sees it.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { formatEther, parseEther } from 'viem';
import { CallUnconfirmed, NETWORKS } from '@effectors/protocol/node';
import {
  FlagNote,
  MAX_MIN_PAID,
  MAX_SLOTS,
  ProtocolDocument,
  ServerError,
  VERDICTS,
  categoryByCode,
  categoryById,
  checkDocument,
  checkResultAgainstProtocol,
  encodeDocument,
  escrowActions,
  flagReasonByCode,
  formatUsdc,
  hashDocument,
  isAddress,
  isHash,
  parseDocument,
  parseUsdc,
  photosOf,
  randomBytes32,
  sha256Hex,
  taskPhase,
  toHex,
  withoutMetadata,
  type AnyDocument,
  type FileEntry,
  type MarketInfo,
  type RejectionNote,
  type ResultManifest,
  type ServerClient,
  type Signer,
  type SlotRecord,
  type TaskDetail,
  type TaskRecord,
  type TaskView,
  type Verdict,
} from '@effectors/protocol';
import { validBeforeOf, type AgentState, type OwnTask } from './state.js';

/** The agent's wallet and its own connection to the chain. Lives on the agent's machine. */
export interface AgentWallet {
  /** The wallet's address: where USDC is received, and the customer key of every task the agent posts. */
  readonly address: string;
  /** Signs with the wallet's key. */
  readonly signer: Signer;
  /** The market as the chain has it. */
  readonly market: MarketInfo;
  /** USDC balance, in units. */
  usdcBalance(): Promise<bigint>;
  /** ETH balance, in wei. The wallet needs ETH only to give some to a server. */
  ethBalance(): Promise<bigint>;
  /**
   * A task as the escrow holds it now, or as it held it at a block, read from
   * the chain, not from the server; null when there is no such task.
   */
  task(taskId: string, atBlock?: bigint): Promise<TaskRecord | null>;
  /** The chain's latest block: its number, and its time in seconds since the Unix epoch. */
  head(): Promise<{ block: bigint; time: number }>;
  /** The slot an executor's key holds in a task, read from the chain; null when it holds none. */
  slot(taskId: string, executor: string): Promise<SlotRecord | null>;
  /** Results the escrow has paid an executor's key for, read from the chain. */
  paidResults(executor: string): Promise<number>;
  /** The address a server's key announced in the market's registry, read from the chain; null when the registry does not list it. */
  serverUrl(key: string): Promise<string | null>;
  /**
   * Sends ETH (in wei) or USDC (in units) to an address in a transaction of
   * the wallet's own, which pays its fee in ETH, and waits until the chain has
   * applied it. Returns the transaction's hash.
   */
  transfer(to: string, asset: 'eth' | 'usdc', amount: bigint): Promise<string>;
  /**
   * Waits until the chain has applied a transaction a server says it sent.
   * Throws if it failed, or if it is not the call `data` to the escrow: the
   * hash is only the server's word.
   */
  applied(txHash: string, data: string): Promise<void>;
}

/** Something the agent asked for cannot be done. The message says why, in words meant for the agent. */
export class AgentError extends Error {}

export type AgentOptions = {
  server: ServerClient;
  /** Opens the wallet on first use: opening checks the market's code on the chain. */
  wallet: () => Promise<AgentWallet>;
  state: AgentState;
  /** Where downloaded result files are put. */
  downloadsDir: string;
  /** Seconds since the Unix epoch. */
  now?: () => number;
  /**
   * How long, in milliseconds, to wait after posting for the server to see
   * the new task before handing it the protocol. A server reads the chain a
   * few blocks behind its head and takes a document only once the chain
   * points at it. Default 60 seconds.
   */
  serverCatchUpMs?: number;
};

export type PostTaskInput = {
  protocol: unknown;
  /** Reward for one result, in USDC, for example "5" or "0.25". */
  rewardUsdc: string;
  /** How many independent executors may do the work, 1 to 5. */
  slots: number;
  /** Hours from now during which a slot can be claimed. */
  claimHours: number;
  /** Hours from now until results must be handed in. */
  workHours: number;
  /** Hours after that during which a result can be rejected. */
  reviewHours: number;
  /**
   * Paid results an executor's key must have before it may take the task.
   * Left out or zero, anyone may take it, a key nobody has seen included.
   */
  minPaidResults?: number | undefined;
  /** Files from the agent's attachments folder to publish with the protocol. */
  attachments?: Attachment[] | undefined;
};

export type Attachment = {
  /** Name of a file in the attachments folder. */
  file: string;
  description?: string | undefined;
  /** For example "application/pdf". Guessed from the file name when left out. */
  mediaType?: string | undefined;
};

const MEDIA_TYPES: Record<string, string> = {
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  zip: 'application/zip',
  stl: 'model/stl',
  step: 'model/step',
  stp: 'model/step',
};

const mediaTypeOf = (name: string): string =>
  MEDIA_TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';

type Unavailable = { unavailable: string };

/**
 * An executor's key across the market. The contract counts only the results
 * it has paid the key for; the rest is the server's count of the key's slots
 * on the chain, null when the server does not answer.
 */
export type ExecutorRecord = {
  /** Results the contract has paid the key for, read from the chain. */
  paid: number;
  /** Results customers rejected, as the server counts them. */
  rejected: number | null;
  /** Tasks the key has taken, this one included, as the server counts them. */
  taken: number | null;
};

export type ResultView = {
  executor: string;
  /** The key's record on the whole market. A new key costs nothing, so a short record says little. */
  executorRecord: ExecutorRecord;
  status: SlotRecord['status'];
  resultHash: string | null;
  /** The manifest, checked against the hash on chain, or why the agent cannot have it. */
  manifest: ResultManifest | Unavailable | null;
  /** Where the manifest does not have the shape the protocol asks for. */
  problems: string[];
  /** Files the manifest lists, and whether the server can hand each one over. */
  files: (FileEntry & { onServer: boolean })[];
  rejection: RejectionNote | Unavailable | null;
};

export type TaskSummary = {
  taskId: string;
  title: string | null;
  mine: boolean;
  category: string;
  phase: string;
  rewardUsdc: string;
  slots: number;
  claimed: number;
  submitted: number;
  /** Results the contract will pay for as things stand. */
  payable: number;
  claimDeadline: string;
  submitDeadline: string;
  reviewDeadline: string;
  closed: boolean;
  refunded: boolean;
  /** Paid results an executor's key must have before it may take the task. */
  minPaidResults: number;
};

export type TaskReport = TaskSummary & {
  /** What the server says about the task; null when it has not seen it. */
  server: { verdict: Verdict | null; reason: string | null; flags: { reason: string | null; note: string | null }[] } | null;
  protocol: ProtocolDocument | Unavailable;
  results: ResultView[];
  /** What the agent did while reading the task, if anything. */
  notes: string[];
};

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

const hours = (value: number, name: string): number => {
  if (!Number.isFinite(value) || value <= 0) throw new AgentError(`${name} must be a positive number of hours`);
  return Math.round(value * 3600);
};

// What a server writes is its own word, and the model that reads the agent's
// answers must be able to tell it from the agent's. Values are kept only when
// they are what they should be: a hash, an address, a number, or one of the
// words this program knows; anything else becomes null. Words a server writes
// are passed on as its own: under a field of the server's, or quoted.

/** The most characters of a server's own words that are passed on. */
const SERVER_WORDS_MAX = 500;

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * True when the message of a ServerError is the error text of the server's
 * answer. ServerClient words three messages itself: a server it cannot reach
 * (status 0), an answer with no error text, and bytes that do not hash to what
 * was asked for. Each is matched whole, so a server that copies one can say
 * nothing else with it.
 */
const serverWrote = (error: ServerError): boolean =>
  !(
    error.status === 0 ||
    error.message === `The server answered HTTP ${error.status}` ||
    (error.status === 502 && /^The server sent bytes that do not hash to [0-9a-f]{64}$/.test(error.message))
  );

/**
 * Why something failed, in words for the agent. The error text of a server's
 * answer is quoted as a JSON string, which escapes every quotation mark,
 * backslash and line break in it, so nothing it says can read as the agent's.
 */
export const reasonOf = (error: unknown): string => {
  if (error instanceof ServerError && serverWrote(error)) {
    return `The server answered HTTP ${error.status}: ${JSON.stringify(cut(error.message, SERVER_WORDS_MAX))}`;
  }
  return error instanceof Error ? error.message : String(error);
};

/** A whole number, at least 0: a count, a deadline or a code. */
const isWhole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** A network as a server names it, if it is one this program knows. */
const networkName = (value: unknown): string | null => NETWORKS.find((network) => network.name === value)?.name ?? null;

/** How a server lists tasks: see ServerInfo.listing. */
const LISTINGS = ['review', 'screen', 'open'] as const;

/** A title as a protocol document may have it: one line of at most 200 characters. */
const titleOf = (value: unknown): string | null => (ProtocolDocument.shape.title.safeParse(value).success ? (value as string) : null);

/**
 * True when a task a server lists has the shape of a record read from the
 * chain, so that every field of its summary is a number, a flag or a hash.
 */
const chainShaped = (task: TaskRecord): boolean =>
  isHash(task.id) &&
  typeof task.reward === 'string' &&
  /^\d+$/.test(task.reward) &&
  [
    task.category,
    task.slots,
    task.claimed,
    task.submitted,
    task.payable,
    task.claimDeadline,
    task.submitDeadline,
    task.reviewDeadline,
    task.minPaid,
  ].every(isWhole) &&
  typeof task.closed === 'boolean' &&
  typeof task.refunded === 'boolean';

/** A server's verdict on a task, if it is one of the four there are, and the reason it gives in its own words. */
const verdictOf = (task: TaskView): { verdict: Verdict | null; reason: string | null } => ({
  verdict: VERDICTS.find((verdict) => verdict === task.verdict) ?? null,
  reason: typeof task.verdictReason === 'string' ? cut(task.verdictReason, SERVER_WORDS_MAX) : null,
});

/** An amount of ETH as a person writes it, "0.002" or "1", in wei; null when it is not one. */
export const parseEth = (text: string): bigint | null => (/^\d+(\.\d{1,18})?$/.test(text.trim()) ? parseEther(text.trim()) : null);

export type SupportInput = {
  /** The key of the server to give to; the server this agent works through when left out. */
  server?: string | undefined;
  /** ETH for the fees the server pays, for example "0.002". */
  eth?: string | undefined;
  /** USDC for whoever runs the server, for example "5". */
  usdc?: string | undefined;
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How long a task's reading waits for the server to list every taken slot. */
const SLOTS_CATCH_UP_MS = 10_000;

/**
 * How long a posting's USDC authorization and a signed close stay usable, in
 * seconds. A server that does not send a call at once can still send it until
 * then, so the shorter the better, as long as a busy server gets it through.
 */
const SIGNED_CALL_VALID_SECONDS = 600;

/**
 * When a call signed now stops working. The contract and the token judge it
 * by block time. A chain that makes a block only when a transaction arrives,
 * as a local one does, may have its latest block far in the past, and a
 * machine's clock may be behind: so the later of the two.
 */
const signedCallEnd = (chainTime: number, clock: number): number => Math.max(chainTime, clock) + SIGNED_CALL_VALID_SECONDS;

/** Runs `work` on every item, a few at a time, so a public endpoint is not asked for everything at once. Keeps the order. */
async function inTurns<T, R>(items: readonly T[], work: (item: T, index: number) => Promise<R>, atOnce = 4): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return results;
}

export class Agent {
  private readonly now: () => number;

  constructor(private readonly options: AgentOptions) {
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private get server(): ServerClient {
    return this.options.server;
  }

  // --- the wallet and the market

  async status() {
    const [info, wallet] = await Promise.all([this.server.info(), this.options.wallet()]);
    const [usdc, eth] = await Promise.all([wallet.usdcBalance(), wallet.ethBalance()]);
    const network = networkName(info.network);
    return {
      network,
      market: {
        escrow: wallet.market.escrow,
        registry: wallet.market.registry,
        token: wallet.market.token.address,
      },
      server: {
        key: isAddress(info.serverKey) ? info.serverKey : null,
        listing: LISTINGS.find((listing) => listing === info.listing) ?? null,
        callsWaiting: isWhole(info.fees.waiting) ? info.fees.waiting : null,
      },
      wallet: { address: wallet.address, usdc: formatUsdc(usdc), eth: formatEther(eth) },
      tasksPosted: this.options.state.ownTasks().length,
      attachmentsFolder: this.options.state.attachmentsDir,
      // The categories this program knows, with its own titles.
      categories: info.categories.flatMap((category) => {
        const known = categoryById(category.id);
        return known ? [{ id: known.id, title: known.title }] : [];
      }),
      notes: [
        'Fees are paid by the server: the wallet needs USDC only for rewards, and no ETH. ETH is needed only to give some to a server with support_server.',
        ...(usdc === 0n
          ? [
              info.faucet
                ? 'The wallet is empty. On this local network, ask for test USDC.'
                : `The wallet is empty. Send USDC on ${network ?? "the market's network"} to its address before posting a task.`,
            ]
          : []),
      ],
    };
  }

  /**
   * Gives a server's wallet ETH for the fees it pays and USDC for whoever runs
   * it. A gift: nothing ties it to the agent's tasks, and nothing gives it
   * back. Each is a transaction of the wallet's own, paid for in ETH, so this
   * is the one thing the agent does that needs ETH.
   */
  async supportServer(input: SupportInput) {
    const eth = input.eth === undefined ? 0n : parseEth(input.eth);
    if (eth === null) throw new AgentError('eth must be an amount of ETH, like "0.002"');
    const usdc = input.usdc === undefined ? 0n : parseUsdc(input.usdc);
    if (usdc === null) throw new AgentError('usdc must be an amount of USDC, like "5" or "0.25"');
    if (eth === 0n && usdc === 0n) throw new AgentError('Say how much to send: eth, usdc or both');

    const [info, wallet] = await Promise.all([this.server.info(), this.options.wallet()]);
    const to = input.server ?? info.serverKey;
    if (!isAddress(to)) throw new AgentError('server must be a server key: an address, 0x and 40 lowercase hex characters');
    // Another server is known only by the registry; the one the agent works through also by its own word.
    const url = await wallet.serverUrl(to);
    if (to !== info.serverKey && url === null) {
      throw new AgentError("No server with that key is in the market's registry. Give only to the server this agent works through or to one the registry lists");
    }
    if (to === wallet.address) throw new AgentError("That is this agent's own wallet");

    const ethHeld = await wallet.ethBalance();
    if (ethHeld === 0n) {
      throw new AgentError(
        `Giving is a transaction of this wallet's own, and its fee is paid in ETH. The wallet holds none: send a little ETH on ${networkName(info.network) ?? "the market's network"} to ${wallet.address} first.`,
      );
    }
    if (eth >= ethHeld) {
      throw new AgentError(`The wallet holds ${formatEther(ethHeld)} ETH: sending ${formatEther(eth)} leaves nothing for the fee`);
    }
    if (usdc > 0n) {
      const held = await wallet.usdcBalance();
      if (held < usdc) throw new AgentError(`The wallet holds ${formatUsdc(held)} USDC, less than ${formatUsdc(usdc)}`);
    }

    const sent: { asset: 'ETH' | 'USDC'; amount: string; transaction: string }[] = [];
    const give = async (asset: 'eth' | 'usdc', amount: bigint) => {
      try {
        const transaction = await wallet.transfer(to, asset, amount);
        sent.push({ asset: asset === 'eth' ? 'ETH' : 'USDC', amount: asset === 'eth' ? formatEther(amount) : formatUsdc(amount), transaction });
      } catch (error) {
        const before = sent.map((one) => `${one.amount} ${one.asset} went through in ${one.transaction}; `).join('');
        const what = asset === 'eth' ? 'ETH' : 'USDC';
        // Sent and not yet confirmed: it may well land, so sending it again could give twice.
        if (error instanceof CallUnconfirmed) {
          throw new AgentError(
            `${before}the ${what} was sent in ${error.hash} and the chain has not confirmed it yet. Do not send it again: check the transaction or the server's balance first. Nothing more was sent.`,
          );
        }
        throw new AgentError(`${before}sending ${what} did not go through: ${reasonOf(error)}`);
      }
    };
    if (usdc > 0n) await give('usdc', usdc);
    if (eth > 0n) await give('eth', eth);

    return {
      to,
      server: url !== null ? { url } : null,
      sent,
      notes: [
        url !== null
          ? 'The market\'s registry lists this server.'
          : 'The registry does not list this key: the server has not announced itself, and that this is its wallet rests on its own word.',
        'This is a gift. Nothing ties it to your tasks, and nothing gives it back.',
      ],
    };
  }

  /** Local network only. */
  async testUsdc() {
    const wallet = await this.options.wallet();
    const { amount } = await this.server.faucet(wallet.address);
    // BigInt repeats in its error any text that is not a number.
    if (typeof amount !== 'string' || !/^\d+$/.test(amount)) throw new AgentError('The server did not say how much test USDC it sent');
    return { sentUsdc: formatUsdc(BigInt(amount)) };
  }

  // --- posting

  /** Checks a protocol document without posting anything. */
  async checkProtocol(protocol: unknown) {
    const checked = checkDocument(ProtocolDocument, protocol);
    if (!checked.ok) return { ok: false as const, problems: checked.problems };
    return { ok: true as const, hash: await hashDocument(checked.document) };
  }

  /** Reads the files to attach and describes each the way a protocol document lists it. */
  private async attach(attachments: Attachment[]): Promise<FileEntry[]> {
    if (attachments.length === 0) return [];
    const { limits } = await this.server.info();
    const entries: FileEntry[] = [];
    let total = 0;
    for (const attachment of attachments) {
      let bytes: Uint8Array;
      try {
        bytes = this.options.state.attachment(attachment.file);
      } catch (error) {
        throw new AgentError(`Cannot attach "${attachment.file}": ${reasonOf(error)}`);
      }
      // A picture is listed, and kept by every server, without its metadata.
      try {
        bytes = withoutMetadata(bytes);
      } catch (error) {
        throw new AgentError(`Cannot attach "${attachment.file}": ${reasonOf(error)}`);
      }
      if (bytes.length > limits.fileBytes) {
        throw new AgentError(`"${attachment.file}" is ${bytes.length} bytes; the server takes files up to ${limits.fileBytes}`);
      }
      total += bytes.length;
      const sha256 = await sha256Hex(bytes);
      // The copy that is sent is the one that was hashed, whatever happens to the file afterwards.
      this.options.state.keepFile(sha256, bytes);
      entries.push({
        name: attachment.file,
        sha256,
        size: bytes.length,
        mediaType: attachment.mediaType ?? mediaTypeOf(attachment.file),
        ...(attachment.description !== undefined && { description: attachment.description }),
      });
    }
    if (total > limits.documentFilesBytes) {
      throw new AgentError(`The attachments are ${total} bytes together; the server takes up to ${limits.documentFilesBytes}`);
    }
    return entries;
  }

  /**
   * Checks the files a protocol document lists by itself, without the
   * `attachments` of `post_task`: each has to be in the attachments folder
   * exactly as the document describes it, or it could never be delivered.
   */
  private async listed(entries: FileEntry[]): Promise<void> {
    for (const entry of entries) {
      let bytes: Uint8Array;
      try {
        bytes = withoutMetadata(this.options.state.attachment(entry.name));
      } catch (error) {
        throw new AgentError(`The protocol lists the attachment "${entry.name}", but ${reasonOf(error)}`);
      }
      if (bytes.length !== entry.size || (await sha256Hex(bytes)) !== entry.sha256) {
        throw new AgentError(
          `The protocol lists the attachment "${entry.name}", but the file in ${this.options.state.attachmentsDir} is a different one. ` +
            'Leave "attachments" out of the document and name the files in the attachments of the request instead',
        );
      }
      this.options.state.keepFile(entry.sha256, bytes);
    }
  }

  /** The bytes of an attached file as they were when the task was posted. */
  private async attachedBytes(entry: FileEntry): Promise<Uint8Array> {
    const kept = this.options.state.keptFile(entry.sha256);
    if (kept !== null && (await sha256Hex(kept)) === entry.sha256) return kept;
    const file = withoutMetadata(this.options.state.attachment(entry.name));
    if ((await sha256Hex(file)) !== entry.sha256) throw new Error('the file in the attachments folder has changed since the task was posted');
    return file;
  }

  /**
   * Gives the server the protocol document of a task this agent posted, and
   * the files it attaches. Sending what the server already has is harmless.
   * Returns what could not be delivered; empty when everything is there.
   */
  private async deliver(own: OwnTask): Promise<string[]> {
    const bytes = this.options.state.keptDocument(own.protocolHash);
    if (bytes === null) return ['this agent has no copy of the protocol document to send'];
    try {
      await this.server.upload(own.protocolHash, bytes);
    } catch (error) {
      return [`the server did not take the protocol document: ${reasonOf(error)}`];
    }
    const parsed = parseDocument(bytes);
    const attachments =
      parsed.ok && parsed.document.schema === 'effectors.protocol/1' ? (parsed.document.attachments ?? []) : [];
    const failures: string[] = [];
    for (const entry of attachments) {
      try {
        await this.server.upload(entry.sha256, await this.attachedBytes(entry));
      } catch (error) {
        failures.push(`the server did not get the attachment "${entry.name}": ${reasonOf(error)}`);
      }
    }
    // Remembered, because a server that holds a task for review shows nobody what it has.
    if (failures.length === 0 && !own.delivered && this.options.state.ownTask(own.taskId) !== null) {
      this.options.state.remember({ ...own, delivered: true });
    }
    return failures;
  }

  /** Waits until the server knows the task, or the wait is over. A server that never does is reported by the delivery after it. */
  private async serverSees(taskId: string): Promise<void> {
    const until = Date.now() + (this.options.serverCatchUpMs ?? 60_000);
    for (;;) {
      const seen = await this.server.task(taskId).catch(() => null);
      if (seen !== null || Date.now() >= until) return;
      await pause(1000);
    }
  }

  async postTask(input: PostTaskInput) {
    const attached = await this.attach(input.attachments ?? []);
    let candidate = input.protocol;
    if (attached.length > 0 && typeof candidate === 'object' && candidate !== null) {
      if ('attachments' in candidate) {
        throw new AgentError('Leave "attachments" out of the protocol document: it is filled in from the files you attach');
      }
      candidate = { ...candidate, attachments: attached };
    }
    const checked = checkDocument(ProtocolDocument, candidate);
    if (!checked.ok) throw new AgentError(`The protocol document is not valid:\n- ${checked.problems.join('\n- ')}`);
    const protocol = checked.document;
    if (attached.length === 0) await this.listed(protocol.attachments ?? []);

    const reward = parseUsdc(input.rewardUsdc);
    if (reward === null || reward <= 0n) throw new AgentError('rewardUsdc must be an amount of USDC, like "5" or "0.25"');
    if (!Number.isInteger(input.slots) || input.slots < 1 || input.slots > MAX_SLOTS) {
      throw new AgentError(`slots must be a whole number from 1 to ${MAX_SLOTS}`);
    }
    const minPaid = input.minPaidResults ?? 0;
    if (!Number.isInteger(minPaid) || minPaid < 0 || minPaid > MAX_MIN_PAID) {
      throw new AgentError(`minPaidResults must be a whole number from 0 to ${MAX_MIN_PAID}`);
    }
    const claimDeadline = this.now() + hours(input.claimHours, 'claimHours');
    const submitDeadline = this.now() + hours(input.workHours, 'workHours');
    if (submitDeadline < claimDeadline) throw new AgentError('workHours must not be shorter than claimHours');
    const reviewDeadline = submitDeadline + hours(input.reviewHours, 'reviewHours');

    const wallet = await this.options.wallet();
    const locked = reward * BigInt(input.slots);
    const held = await wallet.usdcBalance();
    if (held < locked) {
      throw new AgentError(
        `Posting locks ${formatUsdc(locked)} USDC and the wallet holds ${formatUsdc(held)}. Send USDC to ${wallet.address} first.`,
      );
    }

    const protocolHash = await hashDocument(protocol);
    const validBefore = signedCallEnd((await wallet.head()).time, this.now());
    const { taskId, data } = await escrowActions.postTask(
      wallet.signer,
      wallet.market,
      {
        salt: toHex(randomBytes32()),
        protocolHash,
        category: categoryById(protocol.category)!.code,
        reward,
        slots: input.slots,
        claimDeadline,
        submitDeadline,
        reviewDeadline,
        minPaid,
      },
      { validAfter: 0, validBefore },
    );
    const own: OwnTask = { taskId, protocolHash, title: protocol.title, postedAt: this.now(), validBefore };
    // Saved before anything is sent: this copy of the document may be the only one.
    this.options.state.remember(own);
    this.options.state.keepDocument(protocolHash, encodeDocument(protocol));

    // Whatever the server answers, it holds the signed call and can send it
    // until the authorization runs out. Only the chain, read through the
    // agent's own endpoint, says whether the reward is locked, so the note of
    // the task is kept until the chain shows it can no longer be posted.
    const notes: string[] = [];
    try {
      await this.relay(wallet, data);
    } catch (error) {
      const landed = await wallet.task(taskId).catch(() => undefined);
      if (landed === null || landed === undefined) {
        const where = landed === null ? 'The task is not on chain.' : 'The chain could not be read to see whether the task is on it.';
        // The server's words, if any, come last, so that it is plain where they end.
        throw new AgentError(
          `${where} The signed authorization still lets anyone who holds it post the task until ${iso(validBefore)}, so its note is kept: ` +
            'list_my_tasks shows the task if it lands. Posting again signs a second authorization, and both could lock the reward; ' +
            `look at list_my_tasks after that time before posting again. What went wrong: ${reasonOf(error)}`,
        );
      }
      notes.push(`The chain has the task, so the reward is locked, though sending it was reported as failed: ${reasonOf(error)}`);
    }

    // The chain now points at the protocol hash, so the server takes the
    // document once its copy of the chain has the task.
    await this.serverSees(taskId);
    const failures = await this.deliver(own);
    const files = protocol.attachments?.length ?? 0;
    notes.push(
      ...(failures.length === 0
        ? [files === 0 ? 'The server has the protocol document.' : `The server has the protocol document and ${files} attached file(s).`]
        : [
            `The reward is locked, but ${failures.join('; ')}.`,
            'Executors see only what a server has. Reading the task with get_task sends what is missing again.',
          ]),
    );
    const seen = await this.server.task(taskId).catch(() => null);
    return {
      taskId,
      lockedUsdc: formatUsdc(locked),
      claimDeadline: iso(claimDeadline),
      submitDeadline: iso(submitDeadline),
      reviewDeadline: iso(reviewDeadline),
      server: seen ? verdictOf(seen.task) : null,
      notes,
    };
  }

  // --- reading

  private summary(task: TaskRecord, title: string | null): TaskSummary {
    return {
      taskId: task.id,
      title,
      mine: this.options.state.ownTask(task.id) !== null,
      category: categoryByCode(task.category)?.id ?? `unknown (${task.category})`,
      phase: taskPhase(task, this.now()),
      rewardUsdc: formatUsdc(BigInt(task.reward)),
      slots: task.slots,
      claimed: task.claimed,
      submitted: task.submitted,
      payable: task.payable,
      claimDeadline: iso(task.claimDeadline),
      submitDeadline: iso(task.submitDeadline),
      reviewDeadline: iso(task.reviewDeadline),
      closed: task.closed,
      refunded: task.refunded,
      minPaidResults: task.minPaid,
    };
  }

  /** Tasks the server shows, newest first. */
  async marketTasks(query: { category?: string; openOnly?: boolean; limit?: number } = {}) {
    let category: number | undefined;
    if (query.category !== undefined) {
      category = categoryById(query.category)?.code;
      if (category === undefined) throw new AgentError(`Unknown category "${query.category}"`);
    }
    const page = await this.server.tasks({ category, open: query.openOnly, limit: query.limit });
    // Only records with the shape the chain gives one, and a title only if a protocol could have it.
    return { tasks: page.tasks.filter(chainShaped).map((task) => this.summary(task, titleOf(task.title))), more: page.next !== null };
  }

  /** The tasks this agent posted, as the chain has them, and any other task of its wallet a server knows of. */
  async myTasks() {
    const own = this.options.state.ownTasks();
    const wallet = await this.options.wallet();
    const onChain = await inTurns(own, (task) => wallet.task(task.taskId));
    const head = onChain.includes(null) ? await wallet.head().catch(() => null) : null;
    const listed = await inTurns(own, (task, index) => this.ownListing(wallet, task, onChain[index]!, head));
    const noted = new Set(own.map((task) => task.taskId));
    // A task the wallet signed for may be on chain without a note here: posted
    // from another folder, say. The contract lists no tasks, so the server is
    // asked for the wallet's tasks, and each one it names is read from the chain.
    const notes: string[] = [];
    let unnoted: TaskRecord[] = [];
    try {
      const named = (await this.serverTasksOf(wallet.address)).filter((id) => !noted.has(id));
      unnoted = (await inTurns(named, (id) => wallet.task(id))).filter(
        (task): task is TaskRecord => task !== null && task.customer === wallet.address,
      );
    } catch (error) {
      notes.push(`The server did not say which tasks of this wallet it knows, so a task posted from another folder is not listed: ${reasonOf(error)}`);
    }
    return {
      tasks: [
        ...listed,
        ...unnoted.map((task) => ({ ...this.summary(task, null), mine: true, note: 'posted by this wallet; this folder has no note of it' })),
      ],
      ...(notes.length > 0 ? { notes } : {}),
    };
  }

  /**
   * How a task this folder has a note of stands. A note of a task the chain
   * does not have is kept while its authorization can still post it, and
   * dropped once the chain is past the authorization's end without the task:
   * read at that very block, so that an endpoint whose nodes disagree cannot
   * show the task missing from a block it is in.
   */
  private async ownListing(wallet: AgentWallet, task: OwnTask, found: TaskRecord | null, head: { block: bigint; time: number } | null) {
    if (found) return this.summary(found, task.title);
    const until = validBeforeOf(task);
    if (head !== null && head.time >= until) {
      const atHead = await wallet.task(task.taskId, head.block).catch(() => undefined);
      if (atHead) return this.summary(atHead, task.title);
      if (atHead === null) {
        this.options.state.forget(task.taskId);
        return { taskId: task.taskId, title: task.title, mine: true, phase: 'not posted: its authorization ran out before it reached the chain, so its note is dropped' };
      }
    }
    return {
      taskId: task.taskId,
      title: task.title,
      mine: true,
      phase: `not on chain yet: anyone who holds the signed call can still post it until ${iso(until)}`,
    };
  }

  /** The ids of every task of a customer key the server knows, whatever its verdict. */
  private async serverTasksOf(customer: string): Promise<string[]> {
    const ids: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.server.tasks({ customer, limit: 100, before });
      // Only ids: anything else would be repeated by the error of reading it from the chain.
      ids.push(...page.tasks.map((task) => task.id).filter(isHash));
      if (page.next === null) return ids;
      before = page.next;
    }
  }

  /** A document from the server, accepted only if its bytes hash to what the chain holds. */
  private async verified<T extends AnyDocument>(hash: string, schema: T['schema']): Promise<T | Unavailable> {
    let bytes: Uint8Array;
    try {
      bytes = await this.server.download(hash);
    } catch (error) {
      return { unavailable: reasonOf(error) };
    }
    const parsed = parseDocument(bytes);
    if (!parsed.ok) return { unavailable: `not a valid document: ${parsed.problems.slice(0, 3).join('; ')}` };
    if (parsed.document.schema !== schema) return { unavailable: `this is a ${parsed.document.schema} document` };
    return parsed.document as T;
  }

  /** Everything about one task: the chain record, the protocol, and what executors handed in. */
  async task(taskId: string): Promise<TaskReport> {
    if (!isHash(taskId)) throw new AgentError('A task id is 64 lowercase hex characters');
    const wallet = await this.options.wallet();
    const task = await wallet.task(taskId);
    if (!task) throw new AgentError('There is no such task on chain');
    let seen = await this.server.task(taskId).catch(() => null);

    // A task of this agent's own whose documents did not all reach the server:
    // nobody else can supply them, so they are sent again.
    const notes: string[] = [];
    const own = this.options.state.ownTask(taskId);
    if (own !== null && (!own.delivered || this.undelivered(seen))) {
      const failures = await this.deliver(own);
      notes.push(
        failures.length === 0
          ? 'The server lacked documents of this task; they have been sent again.'
          : `The server lacks documents of this task, and sending them again failed: ${failures.join('; ')}.`,
      );
      seen = await this.server.task(taskId).catch(() => null);
    }

    // Who holds the slots comes from the server; the server's latest answer is used for the rest too.
    const listing = await this.slotsOf(wallet, task, seen);
    const { slots, unlisted } = listing;
    seen = listing.seen;
    const protocol = await this.verified<ProtocolDocument>(task.protocolHash, 'effectors.protocol/1');
    const onServer = new Set(seen?.storedFiles ?? []);

    if (listing.overlisted) {
      notes.push(`The server lists more executors than the task's ${task.slots} places, which the contract does not allow; its list was not used.`);
    } else if (unlisted > 0) {
      notes.push(
        `${unlisted} of the ${task.claimed} taken slots are not among those the server lists, so their results are not shown here. ` +
          'The contract counts the slots but does not say who holds them; another server of the market may list them.',
      );
    }
    const records = new Map(await Promise.all(slots.map(async (slot) => [slot.executor, await this.recordOf(wallet, slot.executor)] as const)));

    const results: ResultView[] = [];
    for (const slot of slots) {
      let manifest: ResultView['manifest'] = null;
      const problems: string[] = [];
      if (slot.resultHash !== null) {
        manifest = await this.verified<ResultManifest>(slot.resultHash, 'effectors.result/1');
        if (!('unavailable' in manifest)) {
          // The hash of someone else's result leads to a manifest under their key.
          if (manifest.taskId !== taskId || manifest.executor !== slot.executor) {
            problems.push('the manifest was written for another slot: this result is a copy');
          }
          if (!('unavailable' in protocol)) problems.push(...checkResultAgainstProtocol(protocol, manifest));
        }
      }
      const listed = manifest !== null && !('unavailable' in manifest) ? manifest.files : [];
      results.push({
        executor: slot.executor,
        executorRecord: records.get(slot.executor)!,
        status: slot.status,
        resultHash: slot.resultHash,
        manifest,
        problems,
        files: listed.map((file) => ({ ...file, onServer: onServer.has(file.sha256) })),
        rejection: slot.rejectionHash === null ? null : await this.rejectionNote(slot.rejectionHash, slot.executor, own !== null, notes),
      });
    }

    // The same photo in two results means they did not come from two separate
    // pieces of work. A copy of someone else's manifest is already called one.
    const genuine = results.flatMap((result) =>
      result.manifest !== null && !('unavailable' in result.manifest) && result.manifest.executor === result.executor
        ? [{ result, manifest: result.manifest }]
        : [],
    );
    for (const { result, manifest } of genuine) {
      for (const photo of photosOf(manifest)) {
        for (const other of genuine) {
          if (other.result !== result && other.manifest.files.some((file) => file.sha256 === photo.sha256)) {
            result.problems.push(`photo "${photo.name}" is also a file of the result of ${other.result.executor}`);
          }
        }
      }
    }

    const title = 'unavailable' in protocol ? (this.options.state.ownTask(taskId)?.title ?? null) : protocol.title;
    return {
      ...this.summary(task, title),
      server: seen
        ? {
            ...verdictOf(seen.task),
            flags: seen.flags.map((flag) => ({
              reason: flagReasonByCode(flag.reason)?.title ?? null,
              // The note as its author wrote it, if it is a flag note at all.
              note: flag.note.state === 'public' && FlagNote.safeParse(flag.note.document).success ? flag.note.document.text : null,
            })),
          }
        : null,
      protocol,
      results,
      notes,
    };
  }

  /**
   * The taken slots of a task. The contract counts them but does not say who
   * holds them, so the executors come from the server, each slot is read from
   * the chain, and their number is checked against the contract's count. A
   * server reads the chain a little behind its head, so while it lists fewer
   * it is asked again for a few seconds.
   */
  private async slotsOf(
    wallet: AgentWallet,
    task: TaskRecord,
    seen: TaskDetail | null,
  ): Promise<{ slots: SlotRecord[]; unlisted: number; overlisted: boolean; seen: TaskDetail | null }> {
    const until = Date.now() + Math.min(SLOTS_CATCH_UP_MS, this.options.serverCatchUpMs ?? SLOTS_CATCH_UP_MS);
    // Each executor is read from the chain once, however often the server lists it.
    const read = new Map<string, SlotRecord | null>();
    let listed = seen;
    for (;;) {
      const executors = [...new Set((listed?.slots ?? []).map((slot) => slot.executor.toLowerCase()))].filter((key) => isAddress(key));
      // The contract never lets more executors in than the task has places. A
      // longer list is the server's invention, and reading every key in it
      // would spend the endpoint's allowance at the server's say-so.
      if (executors.length > task.slots) return { slots: [], unlisted: task.claimed, overlisted: true, seen: listed };
      const fresh = executors.filter((executor) => !read.has(executor));
      const records = await inTurns(fresh, (executor) => wallet.slot(task.id, executor));
      fresh.forEach((executor, index) => read.set(executor, records[index]!));
      const slots = executors
        .map((executor) => read.get(executor) ?? null)
        .filter((slot): slot is SlotRecord => slot !== null && slot.taskId === task.id);
      const unlisted = task.claimed - slots.length;
      if (unlisted <= 0 || Date.now() >= until) return { slots, unlisted: Math.max(0, unlisted), overlisted: false, seen: listed };
      await pause(1000);
      listed = await this.server.task(task.id).catch(() => null);
    }
  }

  /** An executor's key across the market: paid results from the contract, the rest from the server. */
  private async recordOf(wallet: AgentWallet, executor: string): Promise<ExecutorRecord> {
    const [paid, standing] = await Promise.all([wallet.paidResults(executor), this.server.standing(executor).catch(() => null)]);
    const count = (value: unknown): number | null => (isWhole(value) ? value : null);
    return { paid, rejected: count(standing?.asExecutor.rejected), taken: count(standing?.asExecutor.claimed) };
  }

  /**
   * The note behind a rejection. One this agent wrote is kept in its folder,
   * and sent again when the server cannot show it: nobody else has it.
   */
  private async rejectionNote(hash: string, executor: string, own: boolean, notes: string[]): Promise<RejectionNote | Unavailable> {
    const note = await this.verified<RejectionNote>(hash, 'effectors.rejection/1');
    const kept = own && 'unavailable' in note ? this.options.state.keptDocument(hash) : null;
    if (kept === null) return note;
    try {
      await this.server.upload(hash, kept);
    } catch (error) {
      notes.push(`The server lacks the note rejecting the result of ${executor}, and sending it again failed: ${reasonOf(error)}.`);
      return note;
    }
    notes.push(`The server lacked the note rejecting the result of ${executor}; it has been sent again.`);
    return this.verified<RejectionNote>(hash, 'effectors.rejection/1');
  }

  /**
   * Uploads a document the chain has just come to point at. A server reads
   * the chain a few blocks behind its head and takes a document only once its
   * copy points at it, so that refusal is met by trying again for a while.
   */
  private async uploadOnceSeen(hash: string, bytes: Uint8Array): Promise<void> {
    const until = Date.now() + (this.options.serverCatchUpMs ?? 60_000);
    for (;;) {
      try {
        await this.server.upload(hash, bytes);
        return;
      } catch (error) {
        if (!(error instanceof ServerError) || error.status !== 404 || Date.now() >= until) throw error;
        await pause(1000);
      }
    }
  }

  /** True when a server shows that it lacks the protocol document of a task, or a file the document attaches. */
  private undelivered(seen: TaskDetail | null): boolean {
    if (seen === null || seen.task.verdict === 'pending' || seen.protocol.state === 'missing') return true;
    if (seen.protocol.state !== 'public') return false;
    return (seen.protocol.document.attachments ?? []).some((file) => !seen.storedFiles.includes(file.sha256));
  }

  /** Downloads one file of a result into the downloads folder, checked against its hash. */
  async fetchFile(taskId: string, sha256: string) {
    if (!isHash(sha256)) throw new AgentError('A file is addressed by 64 lowercase hex characters');
    const report = await this.task(taskId);
    const attachments = 'unavailable' in report.protocol ? [] : (report.protocol.attachments ?? []);
    const entry = [...report.results.flatMap((result) => result.files), ...attachments].find(
      (file) => file.sha256 === sha256,
    );
    if (!entry) throw new AgentError('No document of this task that the agent can read lists that file');

    let bytes: Uint8Array;
    try {
      bytes = await this.server.download(sha256);
    } catch (error) {
      throw new AgentError(`The server did not hand the file over: ${reasonOf(error)}`);
    }
    // A folder for each file, named by its whole hash: two files with the
    // same name in one task never share a path, and a path handed out for
    // one file never holds another's bytes later.
    const dir = path.join(this.options.downloadsDir, taskId.slice(0, 16), sha256);
    mkdirSync(dir, { recursive: true });
    // The name comes from a stranger's manifest; the schema allows no path in it.
    const file = path.join(dir, path.basename(entry.name));
    writeFileSync(file, bytes);
    return { path: file, bytes: bytes.length, name: entry.name, mediaType: entry.mediaType };
  }

  // --- acting as the customer

  /** A task of this agent's on chain: one its wallet posted. */
  private async ownOnChain(taskId: string): Promise<{ wallet: AgentWallet; task: TaskRecord }> {
    if (!isHash(taskId)) throw new AgentError('A task id is 64 lowercase hex characters');
    const wallet = await this.options.wallet();
    const task = await wallet.task(taskId);
    if (!task) throw new AgentError('There is no such task on chain');
    if (task.customer !== wallet.address) throw new AgentError("This agent's wallet did not post that task, so it cannot act as its customer");
    return { wallet, task };
  }

  /** Has the server send a call the wallet signed, and waits until the chain has applied it. */
  private async relay(wallet: AgentWallet, data: string): Promise<void> {
    const txHash = await this.server.relay(data);
    // The chain is asked about a transaction hash only: its endpoint's error would repeat anything else.
    if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error('the server did not answer with a transaction hash');
    await wallet.applied(txHash, data);
  }

  private async send(what: string, wallet: AgentWallet, data: string): Promise<void> {
    try {
      await this.relay(wallet, data);
    } catch (error) {
      throw new AgentError(`${what} did not go through: ${reasonOf(error)}`);
    }
  }

  /** Rejects one result while review is open. The reason is public. */
  async rejectResult(taskId: string, executor: string, reason: string) {
    if (!isAddress(executor)) throw new AgentError('executor must be an executor key: an address, 0x and 40 lowercase hex characters');
    const { wallet } = await this.ownOnChain(taskId);
    const slot = await wallet.slot(taskId, executor);
    if (!slot) throw new AgentError('That executor holds no slot in the task');
    if (slot.resultHash === null) throw new AgentError('That executor has not handed in a result');

    const note: RejectionNote = { schema: 'effectors.rejection/1', taskId, executor, resultHash: slot.resultHash, reason };
    const checked = parseDocument(encodeDocument(note));
    if (!checked.ok) throw new AgentError(`The reason is not valid: ${checked.problems.join('; ')}`);
    const bytes = encodeDocument(note);
    const noteHash = await sha256Hex(bytes);
    // Kept before anything is sent: once the chain points at the note, this copy may be the only one.
    this.options.state.keepDocument(noteHash, bytes);

    await this.send('The rejection', wallet, await escrowActions.rejectResult(wallet.signer, wallet.market, taskId, executor, noteHash));
    let uploaded = 'The server has the rejection note.';
    try {
      await this.uploadOnceSeen(noteHash, bytes);
    } catch (error) {
      uploaded = `The rejection is on chain, but the server did not take the note: ${reasonOf(error)}. Reading the task with get_task sends it again.`;
    }
    return { rejected: executor, notes: [uploaded] };
  }

  /**
   * Ends review now: every result that is not rejected is accepted and can be
   * paid at once, and no more slots can be claimed.
   *
   * `resultsSeen` is how many handed-in results the task had when its
   * results were looked at. The chain must still have that many, and the
   * signed call names the counts of taken slots and of results and works for a
   * few minutes only. So no result handed in after the look is accepted,
   * whoever hands it in. The count is the chain's: a result in a slot the
   * server does not list is in it without having been shown, and get_task
   * says when there are such slots.
   */
  async acceptResults(taskId: string, resultsSeen: number) {
    if (!Number.isInteger(resultsSeen) || resultsSeen < 0 || resultsSeen > MAX_SLOTS) {
      throw new AgentError(`resultsSeen must be a whole number from 0 to ${MAX_SLOTS}: the "submitted" count get_task showed`);
    }
    const { wallet, task } = await this.ownOnChain(taskId);
    if (task.closed) throw new AgentError('The task is already closed');
    if (task.submitted !== resultsSeen) {
      throw new AgentError(
        `The task has ${task.submitted} handed-in result(s), not the ${resultsSeen} that were looked at. ` +
          'Read it with get_task, look at every result, and accept with the count it shows then.',
      );
    }
    // The contract judges deadlines by block time, not by this machine's clock.
    const head = await wallet.head();
    // A close signed now would work only later, when the task may hold results nobody has looked at.
    if (task.claimed !== task.submitted && head.time < task.submitDeadline) {
      throw new AgentError(
        `${task.claimed - task.submitted} executor(s) hold a slot and have not handed in a result. ` +
          `The task can be closed once they do, or after the submit deadline, ${iso(task.submitDeadline)}.`,
      );
    }
    const reviewed = { claimed: task.claimed, submitted: task.submitted };
    const validBefore = signedCallEnd(head.time, this.now());
    const data = await escrowActions.closeTask(wallet.signer, wallet.market, taskId, reviewed, validBefore);
    const notes = ['Executors can now collect their rewards. Take a refund for any slot that is not paid for.'];
    try {
      await this.relay(wallet, data);
    } catch (error) {
      // What the server answers decides nothing: only the chain says whether the task is closed.
      const now = await wallet.task(taskId).catch(() => undefined);
      if (!now?.closed) {
        const where = now === undefined ? 'The chain could not be read to see whether the task is closed.' : 'The task is not closed.';
        // The server's words, if any, come last, so that it is plain where they end.
        throw new AgentError(
          `${where} The signed close can still land until ${iso(validBefore)}, as long as the task has ` +
            `${reviewed.claimed} taken slot(s) and ${reviewed.submitted} result(s); after that it never can. ` +
            `Read the task with get_task before acting on it again. What went wrong: ${reasonOf(error)}`,
        );
      }
      notes.unshift(`The chain shows the task closed, though sending the close was reported as failed: ${reasonOf(error)}`);
      return { closed: taskId, acceptedResults: now.payable, notes };
    }
    return { closed: taskId, acceptedResults: task.payable, notes };
  }

  /** Takes back the reward for every slot that was not claimed, not submitted, or rejected. */
  async refund(taskId: string) {
    const { wallet, task } = await this.ownOnChain(taskId);
    await this.send('The refund', wallet, await escrowActions.refund(wallet.signer, wallet.market, taskId, wallet.address));
    const back = BigInt(task.reward) * BigInt(task.slots - task.payable);
    return { refundedUsdc: formatUsdc(back), to: wallet.address };
  }
}
