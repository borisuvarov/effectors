// Sending a contract call from a wallet that pays its fee: a server sending
// what its users signed, an operator's own calls, an agent that holds ETH.
// The call is tried first, so one the contract would refuse costs nothing and
// comes back with the contract's reason.

import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  type Abi,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { escrowAbi, registryAbi, testUsdcAbi } from '../evm/artifacts.js';

/** The contract refused the call, and nothing was sent. The message is the contract's own reason where it gave one. */
export class CallRefused extends Error {}

/**
 * The call was sent, and whether the chain applied it is not known: the
 * confirmation did not come in time. Sending it again could pay twice.
 */
export class CallUnconfirmed extends Error {
  constructor(readonly hash: Hex) {
    super(`The call was sent in ${hash}, and the chain has not confirmed it yet`);
  }
}

const ERRORS = [...escrowAbi, ...registryAbi, ...testUsdcAbi].filter((item) => item.type === 'error') as Abi;

/** Plain words for the errors of the libraries the contracts are built on. */
const PLAIN: Record<string, string> = {
  ERC20InsufficientBalance: 'Not enough USDC',
  ERC20InsufficientAllowance: 'The escrow contract is not allowed to take that much USDC',
  OwnableUnauthorizedAccount: 'Only the holder of the upgrade key can do this',
};

const errorData = (error: BaseError): Hex | null => {
  let found: Hex | null = null;
  error.walk((inner) => {
    const data = (inner as { data?: unknown }).data;
    const hex = typeof data === 'string' ? data : (data as { data?: unknown } | undefined)?.data;
    if (typeof hex === 'string' && /^0x[0-9a-fA-F]{8}/.test(hex)) {
      found = hex as Hex;
      return true;
    }
    return false;
  });
  return found;
};

/** The reason a contract gave for refusing a call, if the error carries one. */
export function revertReason(error: unknown): string | null {
  if (!(error instanceof BaseError)) return null;
  const reverted = error.walk((inner) => inner instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (reverted?.reason) return reverted.reason;
  if (reverted?.data?.errorName) return PLAIN[reverted.data.errorName] ?? reverted.data.errorName;
  const data = errorData(error);
  if (data !== null) {
    try {
      const decoded = decodeErrorResult({ abi: ERRORS, data });
      if (decoded.errorName === 'Error') return String(decoded.args?.[0]);
      return PLAIN[decoded.errorName] ?? decoded.errorName;
    } catch {
      // Not an error this program knows.
    }
  }
  for (const text of [error.details, error.shortMessage]) {
    const match = /reverted(?: with (?:the following )?reason)?:\s*(.+)/i.exec(text ?? '');
    if (match) return match[1]!.trim().replace(/\.$/, '');
  }
  return null;
}

export type Sender = { account: PrivateKeyAccount; wallet: WalletClient; client: PublicClient };

export type SendOptions = {
  /** The most gas the sender pays for: a call that needs more is refused before anything is sent. */
  gasCap?: bigint;
  /** How long to wait for the chain to confirm, in milliseconds. */
  confirmWithinMs?: number;
  /** ETH sent with the call, in wei. */
  value?: bigint;
  /** Called once the transaction is out, before it is confirmed: from here on it costs gas. */
  onSent?: (hash: Hex) => void;
};

/**
 * Tries the call, sends it, and waits until the chain has applied it. Throws
 * `CallRefused` when the contract refuses it, before anything is spent, and
 * `CallUnconfirmed` when it was sent and no confirmation came in time.
 */
export async function sendCall(sender: Sender, to: string, data: Hex, options: SendOptions = {}): Promise<{ hash: Hex; block: number }> {
  const refused = (error: unknown): never => {
    const reason = revertReason(error);
    if (reason !== null) throw new CallRefused(reason);
    throw error;
  };
  // The estimate runs the call against the latest state, so a refusal shows here.
  const value = options.value ?? 0n;
  const estimate = await sender.client.estimateGas({ account: sender.account, to: to as Hex, data, value }).catch(refused);
  if (options.gasCap !== undefined && estimate > options.gasCap) {
    throw new CallRefused(`The call needs ${estimate} gas; this sender pays for at most ${options.gasCap}`);
  }
  // Some room above the estimate, never above the cap.
  const room = (estimate * 13n) / 10n;
  const gas = options.gasCap !== undefined && room > options.gasCap ? options.gasCap : room;
  // The chain may have moved on since the estimate: a deadline can pass in between.
  const hash = await sender.wallet
    .sendTransaction({ to: to as Hex, data, value, gas, account: sender.account, chain: sender.wallet.chain })
    .catch(refused);
  options.onSent?.(hash);
  let receipt;
  try {
    receipt = await sender.client.waitForTransactionReceipt({ hash, timeout: options.confirmWithinMs ?? 120_000 });
  } catch {
    throw new CallUnconfirmed(hash);
  }
  if (receipt.status !== 'success') throw new CallRefused(`The chain reverted the call in ${hash}`);
  return { hash, block: Number(receipt.blockNumber) };
}
