// The answers of an effectors server's HTTP API, as its clients read them.
// The requests themselves are described in docs/protocol.md.

import type { MarketInfo } from './actions.js';
import type { Category, FlagReason } from './categories.js';
import type { FlagNote, ProtocolDocument, RejectionNote, ResultManifest } from './documents.js';
import type { SlotRecord, TaskPhase, TaskRecord } from './escrow.js';
import type { FlagRecord, ServerRecord } from './registry.js';

/**
 * Whether a server shows a task.
 *  - `pending`: it has no protocol document for the task yet.
 *  - `held`: waiting for the operator to look at it.
 *  - `listed`: shown.
 *  - `unlisted`: refused; the reason says why.
 */
export type Verdict = 'pending' | 'held' | 'listed' | 'unlisted';

export const VERDICTS: readonly Verdict[] = ['pending', 'held', 'listed', 'unlisted'];

/** `GET /api/config` */
export type ServerInfo = {
  /** The server's clock, in seconds since the Unix epoch: what it judges deadlines by. */
  time: number;
  /** The network: `local`, `base-sepolia` or `base`. */
  network: string;
  market: MarketInfo;
  /** The address of the server's wallet: its key in the registry. */
  serverKey: string;
  publicUrl: string | null;
  /** How tasks get listed here: `review`, `screen` or `open`. */
  listing: string;
  faucet: boolean;
  /** Test USDC per faucet request, in units. */
  faucetAmount: string;
  fees: {
    /** Calls waiting for the server wallet. */
    waiting: number;
    /** ETH the server can pay fees with, in wei. */
    serverBalance: string;
  };
  limits: {
    documentBytes: number;
    fileBytes: number;
    documentFilesBytes: number;
  };
  categories: readonly Category[];
  flagReasons: readonly FlagReason[];
};

/** A task as a server shows it: the chain record and what the server adds. */
export type TaskView = TaskRecord & {
  /** When this server first saw the task, in seconds since the Unix epoch. */
  firstSeen: number;
  phase: TaskPhase;
  verdict: Verdict;
  verdictReason: string | null;
  /** Title from the protocol document. Null unless the server shows the task. */
  title: string | null;
  /** How many servers have flagged the task. */
  flags: number;
};

/** `GET /api/tasks` */
export type TaskPage = {
  tasks: TaskView[];
  /** Pass as `before` to get the next page; null on the last page. */
  next: string | null;
};

/** A document as a server answers for it: the content, or why there is none. */
export type DocumentView<T> =
  /** Nothing on chain points at a document here. */
  | { state: 'none' }
  | { state: 'public'; hash: string; document: T }
  /** A result nobody may read until submission is over. */
  | { state: 'sealed'; hash: string }
  /** The server shows this to nobody: the task is not listed there. */
  | { state: 'hidden'; hash: string }
  /** The server does not have the document. */
  | { state: 'missing'; hash: string }
  /** The bytes behind the hash are not a valid document. */
  | { state: 'invalid'; hash: string; problem: string };

export type SlotView = SlotRecord & {
  result: DocumentView<ResultManifest>;
  /** Where the manifest does not have the shape the protocol asks for. Empty unless both are public. */
  resultProblems: string[];
  rejection: DocumentView<RejectionNote>;
  /**
   * True when this server holds the executor's signed call to collect the
   * reward, and sends it once review is over and the result was not rejected.
   * Where it pays is not shown: on the chain it becomes public only when paid.
   */
  payoutArranged: boolean;
};

export type FlagView = FlagRecord & {
  reasonId: string | null;
  reasonTitle: string | null;
  /** True when this server acts on the flag. */
  trusted: boolean;
  note: DocumentView<FlagNote>;
};

/** `GET /api/tasks/{id}` */
export type TaskDetail = {
  task: TaskView;
  protocol: DocumentView<ProtocolDocument>;
  slots: SlotView[];
  flags: FlagView[];
  /** Hashes of the listed files this server can serve. */
  storedFiles: string[];
};

/** `GET /api/keys/{key}` */
export type Standing = {
  key: string;
  asExecutor: { claimed: number; submitted: number; rejected: number; paid: number };
  asCustomer: { tasks: number; results: number; rejected: number };
};

/** `GET /api/keys/{key}/slots`: the slots a key holds as an executor, newest task first. */
export type ExecutorSlots = {
  /** `payoutArranged` as in `SlotView`. */
  slots: { slot: SlotRecord; task: TaskView; payoutArranged: boolean }[];
  /** True when the key holds more slots than a server gives in one answer: the oldest are left out. */
  more: boolean;
};

/**
 * `GET /api/servers`: this server and the ones it trusts, then a few others
 * picked at random, of the registry's entries whose address can be one, each
 * address in its normal form. Anyone can add as many entries as they pay fees
 * for, so not all of them are given.
 */
export type ServerList = {
  servers: (ServerRecord & { self: boolean; trusted: boolean })[];
  /** How many entries the registry holds, whatever their addresses. */
  total: number;
};

/** `POST /api/documents/check` */
export type DocumentCheck = { ok: true; hash: string; schema: string } | { ok: false; problems: string[] };
