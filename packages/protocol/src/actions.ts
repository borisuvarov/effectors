// What a customer or an executor signs, and the contract calls that carry the
// signature. Build a call here and hand its data to a server to send, or send
// it yourself. Works in a browser and in Node.
//
// Every escrow action is authorised by the signature of the key it belongs
// to, so whoever sends the call, and pays its fee, cannot change what it
// does. A task is funded the same way: the customer signs a USDC
// authorization whose nonce is the task id, and the id is the hash of every
// parameter of the task.

import { decodeFunctionData, encodeFunctionData, recoverTypedDataAddress, type LocalAccount } from 'viem';
import { bytes32, type Hex } from './bytes.js';
import { ESCROW_FUNCTIONS, escrowAbi, taskIdOf, taskParamsArg, type EscrowFunction, type TaskParams } from './escrow.js';
import { registryAbi } from './registry.js';

/** The token rewards are paid in, as a signer needs to know it. */
export type TokenInfo = {
  address: string;
  /** The name and version of the token's EIP-712 domain. */
  name: string;
  version: string;
  symbol: string;
  decimals: number;
};

/** A market as a client needs to know it to sign for it. */
export type MarketInfo = {
  chainId: number;
  escrow: string;
  registry: string;
  token: TokenInfo;
};

/** A key that signs. A viem local account is one. */
export type Signer = Pick<LocalAccount, 'address' | 'signTypedData'>;

/** The address of a signer, in the form this platform writes keys. */
export const keyOf = (signer: Signer): string => signer.address.toLowerCase();

export const escrowDomain = (market: MarketInfo) =>
  ({ name: 'effectors escrow', version: '1', chainId: market.chainId, verifyingContract: market.escrow as Hex }) as const;

export const ESCROW_TYPES = {
  Claim: [{ name: 'taskId', type: 'bytes32' }],
  Submit: [
    { name: 'taskId', type: 'bytes32' },
    { name: 'resultHash', type: 'bytes32' },
  ],
  Reject: [
    { name: 'taskId', type: 'bytes32' },
    { name: 'executor', type: 'address' },
    { name: 'reasonHash', type: 'bytes32' },
  ],
  Close: [
    { name: 'taskId', type: 'bytes32' },
    { name: 'claimed', type: 'uint8' },
    { name: 'submitted', type: 'uint8' },
    { name: 'validBefore', type: 'uint64' },
  ],
  Collect: [
    { name: 'taskId', type: 'bytes32' },
    { name: 'recipient', type: 'address' },
  ],
  Refund: [
    { name: 'taskId', type: 'bytes32' },
    { name: 'recipient', type: 'address' },
  ],
} as const;

const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

type EscrowMessage = keyof typeof ESCROW_TYPES;

const signEscrow = (signer: Signer, market: MarketInfo, primaryType: EscrowMessage, message: Record<string, unknown>) =>
  signer.signTypedData({ domain: escrowDomain(market), types: ESCROW_TYPES, primaryType, message } as never);

/** A call to the escrow contract that any sender can make: the user's signature is inside. */
export type EscrowCallData = Hex;

/** When a USDC authorization may be used, in seconds since the Unix epoch. */
export type Validity = { validAfter: number; validBefore: number };

export const escrowActions = {
  /**
   * Customer: publish a task and lock its reward. The task id is known before
   * anything is sent, so a customer can record it first.
   */
  async postTask(signer: Signer, market: MarketInfo, params: TaskParams, validity: Validity) {
    const customer = keyOf(signer);
    const taskId = taskIdOf(market.chainId, market.escrow, customer, params);
    const authorization = await signer.signTypedData({
      domain: {
        name: market.token.name,
        version: market.token.version,
        chainId: market.chainId,
        verifyingContract: market.token.address as Hex,
      },
      types: RECEIVE_TYPES,
      primaryType: 'ReceiveWithAuthorization',
      message: {
        from: customer as Hex,
        to: market.escrow as Hex,
        value: params.reward * BigInt(params.slots),
        validAfter: BigInt(validity.validAfter),
        validBefore: BigInt(validity.validBefore),
        nonce: bytes32(taskId),
      },
    });
    const data = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'postTask',
      args: [taskParamsArg(params), customer as Hex, BigInt(validity.validAfter), BigInt(validity.validBefore), authorization],
    });
    return { taskId, data };
  },

  /** Executor: take a free slot. */
  async claimSlot(signer: Signer, market: MarketInfo, taskId: string): Promise<EscrowCallData> {
    const signature = await signEscrow(signer, market, 'Claim', { taskId: bytes32(taskId) });
    return encodeFunctionData({ abi: escrowAbi, functionName: 'claimSlot', args: [bytes32(taskId), keyOf(signer) as Hex, signature] });
  },

  /** Executor: record the hash of the result manifest. */
  async submitResult(signer: Signer, market: MarketInfo, taskId: string, resultHash: string): Promise<EscrowCallData> {
    const signature = await signEscrow(signer, market, 'Submit', { taskId: bytes32(taskId), resultHash: bytes32(resultHash) });
    return encodeFunctionData({
      abi: escrowAbi,
      functionName: 'submitResult',
      args: [bytes32(taskId), keyOf(signer) as Hex, bytes32(resultHash), signature],
    });
  },

  /** Customer: reject a result while review is open. `reasonHash` is the hash of a rejection note. */
  async rejectResult(signer: Signer, market: MarketInfo, taskId: string, executor: string, reasonHash: string): Promise<EscrowCallData> {
    const signature = await signEscrow(signer, market, 'Reject', {
      taskId: bytes32(taskId),
      executor,
      reasonHash: bytes32(reasonHash),
    });
    return encodeFunctionData({
      abi: escrowAbi,
      functionName: 'rejectResult',
      args: [bytes32(taskId), executor as Hex, bytes32(reasonHash), signature],
    });
  },

  /**
   * Customer: end review now, so that executors are paid without waiting for
   * the deadline. `reviewed` holds the task's counts of claimed and submitted
   * slots as the customer saw them: the call works only while the task still
   * has those counts, and only before `validBefore`, in seconds since the Unix
   * epoch. So it accepts the results the customer reviewed and no others.
   */
  async closeTask(
    signer: Signer,
    market: MarketInfo,
    taskId: string,
    reviewed: { claimed: number; submitted: number },
    validBefore: number,
  ): Promise<EscrowCallData> {
    const message = {
      taskId: bytes32(taskId),
      claimed: reviewed.claimed,
      submitted: reviewed.submitted,
      validBefore: BigInt(validBefore),
    };
    const signature = await signEscrow(signer, market, 'Close', message);
    return encodeFunctionData({
      abi: escrowAbi,
      functionName: 'closeTask',
      args: [message.taskId, message.claimed, message.submitted, message.validBefore, signature],
    });
  },

  /** Executor: take the reward at any address. The address becomes public. */
  async collectPayout(signer: Signer, market: MarketInfo, taskId: string, recipient: string): Promise<EscrowCallData> {
    const signature = await signEscrow(signer, market, 'Collect', { taskId: bytes32(taskId), recipient });
    return encodeFunctionData({
      abi: escrowAbi,
      functionName: 'collectPayout',
      args: [bytes32(taskId), keyOf(signer) as Hex, recipient as Hex, signature],
    });
  },

  /** Customer: take back the reward for slots that were not paid for. */
  async refund(signer: Signer, market: MarketInfo, taskId: string, recipient: string): Promise<EscrowCallData> {
    const signature = await signEscrow(signer, market, 'Refund', { taskId: bytes32(taskId), recipient });
    return encodeFunctionData({ abi: escrowAbi, functionName: 'refund', args: [bytes32(taskId), recipient as Hex, signature] });
  },
};

/** An escrow call as a sender sees it before sending. */
export type DecodedEscrowCall = { functionName: EscrowFunction; args: readonly unknown[] };

/** Reads the data of an escrow call. Null when it is not a call to one of the escrow's functions for users. */
export function readEscrowCall(data: string): DecodedEscrowCall | null {
  try {
    const decoded = decodeFunctionData({ abi: escrowAbi, data: data as Hex });
    if (!(ESCROW_FUNCTIONS as readonly string[]).includes(decoded.functionName)) return null;
    return { functionName: decoded.functionName as EscrowFunction, args: decoded.args ?? [] };
  } catch {
    return null;
  }
}

/** A signed `collectPayout` call, read and checked: who signed it, for which task, and where it pays. */
export type CollectCall = { taskId: string; executor: string; recipient: string };

/**
 * Reads a `collectPayout` call and checks, without the chain, that the key it
 * names signed it for this market. A signature that does not check out here is
 * not one the contract would take from a plain key. Returns why not otherwise.
 */
export async function readCollectCall(market: MarketInfo, data: string): Promise<CollectCall | { problem: string }> {
  const call = readEscrowCall(data);
  if (call === null || call.functionName !== 'collectPayout') return { problem: 'This is not a collectPayout call to the escrow contract' };
  const [taskId, executor, recipient, signature] = call.args as [Hex, Hex, Hex, Hex];
  const payee = recipient.toLowerCase();
  if (/^0x0{40}$/.test(payee)) return { problem: 'The call pays to no address' };
  if (payee === market.escrow.toLowerCase()) return { problem: 'The call pays to the escrow, which the contract refuses' };
  let signer: string;
  try {
    signer = await recoverTypedDataAddress({
      domain: escrowDomain(market),
      types: ESCROW_TYPES,
      primaryType: 'Collect',
      message: { taskId, recipient },
      signature,
    });
  } catch {
    return { problem: 'The signature cannot be read' };
  }
  if (signer.toLowerCase() !== executor.toLowerCase()) return { problem: 'The call is not signed by the key it names' };
  return { taskId: taskId.slice(2).toLowerCase(), executor: executor.toLowerCase(), recipient: payee };
}

/** A call a server makes to the registry from its own wallet. */
export type RegistryCall = { contract: 'registry'; functionName: string; data: Hex };

const registryCall = <F extends 'announce' | 'withdraw' | 'flagTask' | 'unflagTask'>(functionName: F, args: readonly unknown[]): RegistryCall => ({
  contract: 'registry',
  functionName,
  data: encodeFunctionData({ abi: registryAbi, functionName, args } as never),
});

export const registryCalls = {
  /** Operator: add the server to the registry, or change its URL. */
  announce: (url: string) => registryCall('announce', [url]),
  /** Operator: remove the server from the registry. */
  withdraw: () => registryCall('withdraw', []),
  /** Operator: flag a task. `noteHash` is the hash of a flag note, if the server keeps one. */
  flagTask: (taskId: string, reason: number, noteHash: string | null) =>
    registryCall('flagTask', [bytes32(taskId), reason, bytes32(noteHash ?? '0'.repeat(64))]),
  /** Operator: take a flag back. */
  unflagTask: (taskId: string) => registryCall('unflagTask', [bytes32(taskId)]),
};
