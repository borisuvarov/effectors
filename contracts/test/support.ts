// A market on a throwaway chain for the contract tests, and the people who
// use it: a customer, executors, and a relayer that sends what they sign.

import type { Hex } from 'viem';
import {
  escrowAbi,
  escrowActions,
  keyOf,
  type MarketInfo,
  type Signer,
  type TaskParams,
} from '@effectors/protocol';
import { accountOf, publicClientOf, sendCall, walletClientOf, type Sender } from '@effectors/protocol/node';
import { ANVIL_KEYS, deployTestMarket, newKey, startAnvil, type Anvil, type TestMarket } from '@effectors/protocol/testing';

export const T0 = 1_800_000_000;
export const REWARD = 5_000_000n; // 5 USDC

export type World = {
  anvil: Anvil;
  test: TestMarket;
  market: MarketInfo;
  /** Sends calls for others and pays their fees, as a server would. */
  relayer: Sender;
  customer: Signer;
  alice: Signer;
  bob: Signer;
  carol: Signer;
  /** Where payouts and refunds go: addresses that hold nothing at first. */
  wallets: { customer: string; alice: string; bob: string };
};

export async function startWorld(): Promise<World> {
  const anvil = await startAnvil(T0);
  const test = await deployTestMarket(anvil);
  const account = accountOf(ANVIL_KEYS[1]!);
  const relayer: Sender = { account, wallet: walletClientOf(anvil.network, account), client: publicClientOf(anvil.network) };
  return {
    anvil,
    test,
    market: test.market,
    relayer,
    customer: newKey().account,
    alice: newKey().account,
    bob: newKey().account,
    carol: newKey().account,
    wallets: { customer: newKey().address, alice: newKey().address, bob: newKey().address },
  };
}

export async function stopWorld(world: World): Promise<void> {
  world.test.cleanup();
  await world.anvil.stop();
}

/** Sends a call through the relayer and returns the block it landed in. */
export const relay = (world: World, data: Hex) => sendCall(world.relayer, world.market.escrow, data);

let salt = 1;
export const freshSalt = (): string => (salt++).toString(16).padStart(64, '0');

/** A task posted at block time `now`; deadlines 100, 200 and 300 seconds later. */
export const taskParams = (now: number, overrides: Partial<TaskParams> = {}): TaskParams => ({
  salt: freshSalt(),
  protocolHash: 'ab'.repeat(32),
  category: 3,
  reward: REWARD,
  slots: 2,
  claimDeadline: now + 100,
  submitDeadline: now + 200,
  reviewDeadline: now + 300,
  minPaid: 0,
  ...overrides,
});

/** Mints the customer what the task locks, and posts it. Returns the task id. */
export async function post(world: World, params: TaskParams, customer: Signer = world.customer): Promise<string> {
  await world.test.mintUsdc(keyOf(customer), params.reward * BigInt(params.slots));
  const now = await world.anvil.time();
  const { taskId, data } = await escrowActions.postTask(customer, world.market, params, {
    validAfter: 0,
    validBefore: now + 3600,
  });
  await relay(world, data);
  return taskId;
}

export async function readTask(world: World, taskId: string) {
  return world.anvil.client.readContract({
    address: world.market.escrow as Hex,
    abi: escrowAbi,
    functionName: 'getTask',
    args: [`0x${taskId}`],
  });
}

export async function readSlot(world: World, slotId: string) {
  return world.anvil.client.readContract({
    address: world.market.escrow as Hex,
    abi: escrowAbi,
    functionName: 'getSlot',
    args: [`0x${slotId}`],
  });
}

export const balance = (world: World, address: string) => world.test.usdcBalance(address);
