// The escrow contract as programs use it: the ids it derives, and its state as
// plain records.

import { encodeAbiParameters, keccak256, toBytes } from 'viem';
import { bytes32, hashOf, type Hex } from './bytes.js';

export { escrowAbi } from './evm/artifacts.js';

/** The escrow functions a user signs for and anyone may send. */
export const ESCROW_FUNCTIONS = [
  'postTask',
  'claimSlot',
  'submitResult',
  'rejectResult',
  'closeTask',
  'collectPayout',
  'refund',
] as const;
export type EscrowFunction = (typeof ESCROW_FUNCTIONS)[number];

/** What the contract's `VERSION` must say for this build to work with it. */
export const ESCROW_VERSION = 'effectors-escrow/5';

/** The most result slots one task can have. */
export const MAX_SLOTS = 5;

/** The most paid results a task can ask of an executor's key: what the contract's 16-bit field holds. */
export const MAX_MIN_PAID = 65_535;

/**
 * The latest time a deadline can be: the last second of the year 9999. The
 * contract refuses later ones, so every program can count with them.
 */
export const MAX_TIME = 253_402_300_799;

export type SlotStatus = 'claimed' | 'submitted' | 'rejected' | 'paid';

/** The contract's slot states, by number. 0 is a slot nobody holds. */
export const SLOT_STATUS: readonly (SlotStatus | null)[] = [null, 'claimed', 'submitted', 'rejected', 'paid'];

/** A task as the contract holds it. Hashes and ids are hex, keys are addresses, times are seconds since the Unix epoch. */
export type TaskRecord = {
  id: string;
  /** The address of the key the customer posted with. */
  customer: string;
  protocolHash: string;
  category: number;
  /** Reward for one result, in USDC units (1 USDC = 1,000,000), as a decimal string. */
  reward: string;
  slots: number;
  claimed: number;
  submitted: number;
  payable: number;
  claimDeadline: number;
  submitDeadline: number;
  reviewDeadline: number;
  closed: boolean;
  refunded: boolean;
  /** Results the contract must have paid an executor's key for before the key may take a slot. */
  minPaid: number;
};

export type SlotRecord = {
  id: string;
  taskId: string;
  /** The address of the executor's key. */
  executor: string;
  resultHash: string | null;
  rejectionHash: string | null;
  status: SlotStatus;
};

export type EscrowState = { tasks: TaskRecord[]; slots: SlotRecord[] };

/** What a customer chooses when posting a task. Hashes are 64 hex characters. */
export type TaskParams = {
  /** Any 32 bytes, as hex, that make this task's id unique for the customer. */
  salt: string;
  protocolHash: string;
  /** Category code, see `CATEGORIES`. */
  category: number;
  /** Reward for one result, in USDC units. The contract locks `reward * slots`. */
  reward: bigint;
  slots: number;
  /** Deadlines as block times, in seconds since the Unix epoch. */
  claimDeadline: number;
  submitDeadline: number;
  reviewDeadline: number;
  /**
   * Paid results an executor's key must have before it may take a slot, 0 to
   * `MAX_MIN_PAID`. Zero opens the task to a key nobody has seen.
   */
  minPaid: number;
};

/** The parameters in the form the contract's `TaskParams` struct takes. */
export const taskParamsArg = (p: TaskParams) => ({
  salt: bytes32(p.salt),
  protocolHash: bytes32(p.protocolHash),
  category: p.category,
  reward: p.reward,
  slots: p.slots,
  claimDeadline: BigInt(p.claimDeadline),
  submitDeadline: BigInt(p.submitDeadline),
  reviewDeadline: BigInt(p.reviewDeadline),
  minPaid: p.minPaid,
});

const TASK_TAG = keccak256(toBytes('effectors:task:v1'));

const TASK_PARAMS = {
  type: 'tuple',
  components: [
    { name: 'salt', type: 'bytes32' },
    { name: 'protocolHash', type: 'bytes32' },
    { name: 'category', type: 'uint8' },
    { name: 'reward', type: 'uint128' },
    { name: 'slots', type: 'uint8' },
    { name: 'claimDeadline', type: 'uint64' },
    { name: 'submitDeadline', type: 'uint64' },
    { name: 'reviewDeadline', type: 'uint64' },
    { name: 'minPaid', type: 'uint16' },
  ],
} as const;

/**
 * The id the escrow contract gives a task: the hash of everything the
 * customer chose, the customer's address, and where the market is. It is
 * also the nonce of the USDC authorization that funds the task.
 */
export function taskIdOf(chainId: number, escrow: string, customer: string, params: TaskParams): string {
  return hashOf(
    keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, TASK_PARAMS],
        [TASK_TAG, BigInt(chainId), escrow as Hex, customer as Hex, taskParamsArg(params)],
      ),
    ),
  );
}

export const slotIdOf = (taskId: string, executor: string): string =>
  hashOf(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }], [bytes32(taskId), executor as Hex])));

/**
 * Results the contract has paid an executor's key for: the number a claim is
 * checked against when a task asks for paid results. It equals the number of
 * the key's slots in the `paid` state.
 */
export const paidResultsOf = (state: EscrowState, executor: string): number =>
  state.slots.filter((slot) => slot.executor === executor && slot.status === 'paid').length;

export type TaskPhase =
  /** Slots can be claimed. */
  | 'open'
  /** No more claims; results can still be submitted. */
  | 'working'
  /** No more results; the customer can reject. */
  | 'review'
  /** Review is over: payouts and the refund can be taken. */
  | 'settled';

type Timing = Pick<
  TaskRecord,
  'slots' | 'claimed' | 'submitted' | 'claimDeadline' | 'submitDeadline' | 'reviewDeadline' | 'closed'
>;

/** True once the contract will accept no more results for the task. */
export const submissionOver = (task: Timing, now: number): boolean =>
  task.closed ||
  now >= task.submitDeadline ||
  task.submitted === task.slots ||
  (now >= task.claimDeadline && task.submitted === task.claimed);

/**
 * Where a task stands at block time `now`. A block's clock can differ from a
 * wall clock by some seconds, so near a deadline the contract may still
 * disagree.
 */
export function taskPhase(task: Timing, now: number): TaskPhase {
  if (task.closed || now >= task.reviewDeadline) return 'settled';
  if (submissionOver(task, now)) return 'review';
  if (now >= task.claimDeadline || task.claimed === task.slots) return 'working';
  return 'open';
}

/**
 * Results stay sealed while another executor could still hand in a copy.
 * They are public from the moment submission is over.
 */
export const resultsRevealed = submissionOver;
