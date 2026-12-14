// The escrow contract on a real EVM: anvil, with the compiled contract behind
// its proxy and a test USDC. Calls are signed by the people they belong to
// and sent by a relayer, as a server sends them.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionData, type Hex } from 'viem';
import {
  escrowAbi,
  escrowActions,
  keyOf,
  slotIdOf,
  taskIdOf,
  taskParamsArg,
  type Signer,
  type TaskParams,
} from '@effectors/protocol';
import { sendCall, publicClientOf, walletClientOf } from '@effectors/protocol/node';
import { newKey } from '@effectors/protocol/testing';
import {
  REWARD,
  balance,
  post,
  readSlot,
  readTask,
  relay,
  startWorld,
  stopWorld,
  taskParams,
  type World,
} from './support.js';

let world: World;
let snapshot: Hex | null = null;
let now: number;

beforeAll(async () => {
  world = await startWorld();
}, 60_000);

afterAll(async () => {
  await stopWorld(world);
});

beforeEach(async () => {
  if (snapshot !== null) await world.anvil.revert(snapshot);
  snapshot = await world.anvil.snapshot();
  now = await world.anvil.time();
});

const at = (offset: number) => world.anvil.setTime(now + offset);

const claim = async (taskId: string, executor: Signer) => relay(world, await escrowActions.claimSlot(executor, world.market, taskId));
const submit = async (taskId: string, executor: Signer, hash = 'cd'.repeat(32)) =>
  relay(world, await escrowActions.submitResult(executor, world.market, taskId, hash));
const reject = async (taskId: string, executor: Signer, by: Signer = world.customer) =>
  relay(world, await escrowActions.rejectResult(by, world.market, taskId, keyOf(executor), 'ef'.repeat(32)));
/** Signs a close for the task as it stands now, good for an hour, unless told otherwise. */
const signClose = async (taskId: string, by: Signer = world.customer, options: { validFor?: number } = {}) => {
  const task = await readTask(world, taskId);
  const validBefore = (await world.anvil.time()) + (options.validFor ?? 3600);
  return escrowActions.closeTask(by, world.market, taskId, { claimed: task.claimed, submitted: task.submitted }, validBefore);
};
const close = async (taskId: string, by: Signer = world.customer) => relay(world, await signClose(taskId, by));
const collect = async (taskId: string, executor: Signer, recipient: string) =>
  relay(world, await escrowActions.collectPayout(executor, world.market, taskId, recipient));
const refund = async (taskId: string, recipient: string, by: Signer = world.customer) =>
  relay(world, await escrowActions.refund(by, world.market, taskId, recipient));

const slotOf = (taskId: string, executor: Signer) => readSlot(world, slotIdOf(taskId, keyOf(executor)));

describe('posting a task', () => {
  it('locks the reward for every slot, taken from the customer by their signature', async () => {
    const params = taskParams(now, { slots: 3 });
    const id = await post(world, params);

    expect(await balance(world, world.market.escrow)).toBe(3n * REWARD);
    expect(await balance(world, keyOf(world.customer))).toBe(0n);
    const task = await readTask(world, id);
    expect(task.customer.toLowerCase()).toBe(keyOf(world.customer));
    expect(task).toMatchObject({ reward: REWARD, slots: 3, claimed: 0, submitted: 0, payable_: 0, closed: false, refunded: false });
  });

  it('gives the task the id a client computes before sending', async () => {
    const params = taskParams(now);
    const id = await post(world, params);

    expect(id).toBe(taskIdOf(world.market.chainId, world.market.escrow, keyOf(world.customer), params));
    expect((await readTask(world, id)).protocolHash).toBe(`0x${params.protocolHash}`);
  });

  it('rejects a second task with the same id', async () => {
    const params = taskParams(now);
    await post(world, params);

    await expect(post(world, params)).rejects.toThrow('Task already exists');
    expect(await balance(world, world.market.escrow)).toBe(2n * REWARD);
  });

  it('cannot be changed by the sender: the authorization covers every parameter', async () => {
    const params = taskParams(now);
    await world.test.mintUsdc(keyOf(world.customer), 10n * REWARD);
    const validity = { validAfter: 0, validBefore: now + 3600 };
    const cheap = await escrowActions.postTask(world.customer, world.market, { ...params, reward: 1n }, validity);
    const { args } = decodeFunctionData({ abi: escrowAbi, data: cheap.data });
    // The customer agreed to a task with a reward of one unit; the sender tries it with five USDC.
    const forged = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'postTask',
      args: [taskParamsArg(params), args[1] as Hex, 0n, BigInt(now + 3600), args[4] as Hex],
    });

    await expect(relay(world, forged)).rejects.toThrow('invalid signature');
    expect(await balance(world, world.market.escrow)).toBe(0n);
  });

  it('takes a task of any size the customer can pay for', async () => {
    await post(world, taskParams(now, { reward: 1_000_000_000_000n, slots: 5 }));
  });

  it('refuses a task whose customer cannot pay', async () => {
    const params = taskParams(now);
    const { data } = await escrowActions.postTask(world.customer, world.market, params, { validAfter: 0, validBefore: now + 3600 });

    await expect(relay(world, data)).rejects.toThrow('Not enough USDC');
  });

  it('refuses an authorization that has expired', async () => {
    const params = taskParams(now);
    await world.test.mintUsdc(keyOf(world.customer), 2n * REWARD);
    const { data } = await escrowActions.postTask(world.customer, world.market, params, { validAfter: 0, validBefore: now + 10 });
    await at(20);

    await expect(relay(world, data)).rejects.toThrow('authorization is expired');
  });

  const changes: [string, (p: TaskParams) => Partial<TaskParams>, string][] = [
    ['no reward', () => ({ reward: 0n }), 'Reward must be greater than zero'],
    ['no slots', () => ({ slots: 0 }), 'A task needs at least one slot'],
    ['six slots', () => ({ slots: 6 }), 'A task has at most five slots'],
    ['a claim deadline in the past', () => ({ claimDeadline: now - 1 }), 'Claim deadline must be in the future'],
    ['a submit deadline before the claim deadline', (p) => ({ submitDeadline: p.claimDeadline - 1 }), 'Submit deadline is before the claim deadline'],
    ['a review deadline at the submit deadline', (p) => ({ reviewDeadline: p.submitDeadline }), 'Review deadline must be after the submit deadline'],
    ['a review deadline after the year 9999', () => ({ reviewDeadline: 253_402_300_800 }), 'Review deadline is too far in the future'],
  ];

  it.each(changes)('refuses %s', async (_, change, message) => {
    const params = taskParams(now);
    await expect(post(world, { ...params, ...change(params) })).rejects.toThrow(message);
  });

  it('can be posted by a customer who pays the fee and has approved the amount', async () => {
    const own = newKey();
    const wallet = walletClientOf(world.anvil.network, own.account);
    const sender = { account: own.account, wallet, client: publicClientOf(world.anvil.network) };
    const fund = await world.relayer.wallet.sendTransaction({
      to: own.address as Hex,
      value: 10n ** 18n,
      account: world.relayer.account,
      chain: world.relayer.wallet.chain,
    });
    await world.anvil.client.waitForTransactionReceipt({ hash: fund });
    await world.test.mintUsdc(own.address, 2n * REWARD);
    const approve = await wallet.writeContract({
      address: world.market.token.address as Hex,
      abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }],
      functionName: 'approve',
      args: [world.market.escrow as Hex, 2n * REWARD],
      account: own.account,
      chain: wallet.chain,
    });
    await world.anvil.client.waitForTransactionReceipt({ hash: approve });

    const params = taskParams(now);
    const { taskId, data } = await escrowActions.postTask(own.account, world.market, params, { validAfter: 0, validBefore: now + 3600 });
    const direct = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'postTask',
      args: [taskParamsArg(params), own.address as Hex, 0n, 0n, '0x'],
    });
    expect(data).not.toBe(direct);
    await sendCall(sender, world.market.escrow, direct);

    expect((await readTask(world, taskId)).customer.toLowerCase()).toBe(own.address);
    expect(await balance(world, world.market.escrow)).toBe(2n * REWARD);
  });

  it('cannot be posted for someone else without their authorization', async () => {
    const params = taskParams(now);
    await world.test.mintUsdc(keyOf(world.customer), 2n * REWARD);
    const data = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'postTask',
      args: [taskParamsArg(params), keyOf(world.customer) as Hex, 0n, 0n, '0x'],
    });

    await expect(relay(world, data)).rejects.toThrow('Only the customer can post without an authorization');
  });
});

describe('claiming a slot', () => {
  let id: string;
  beforeEach(async () => {
    id = await post(world, taskParams(now));
  });

  it('records the executor key and the task against the slot', async () => {
    await claim(id, world.alice);

    const slot = await slotOf(id, world.alice);
    expect(slot.executor.toLowerCase()).toBe(keyOf(world.alice));
    expect(slot.taskId).toBe(`0x${id}`);
    expect(slot.state).toBe(1);
    expect((await readTask(world, id)).claimed).toBe(1);
  });

  it('gives one key at most one slot', async () => {
    await claim(id, world.alice);

    await expect(claim(id, world.alice)).rejects.toThrow('This key already holds a slot in the task');
  });

  it('stops when every slot is taken', async () => {
    await claim(id, world.alice);
    await claim(id, world.bob);

    await expect(claim(id, world.carol)).rejects.toThrow('No free slots');
  });

  it('closes at the claim deadline', async () => {
    await at(100);

    await expect(claim(id, world.alice)).rejects.toThrow('Claiming is closed');
  });

  it('rejects an unknown task', async () => {
    await expect(claim('99'.repeat(32), world.alice)).rejects.toThrow('Unknown task');
  });

  it('needs the signature of the key it claims for', async () => {
    const signed = await escrowActions.claimSlot(world.alice, world.market, id);
    const { args } = decodeFunctionData({ abi: escrowAbi, data: signed });
    const forBob = encodeFunctionData({ abi: escrowAbi, functionName: 'claimSlot', args: [`0x${id}`, keyOf(world.bob) as Hex, args[2] as Hex] });

    await expect(relay(world, forBob)).rejects.toThrow('Not signed by the executor');
  });
});

describe('submitting a result', () => {
  let id: string;
  beforeEach(async () => {
    id = await post(world, taskParams(now));
    await claim(id, world.alice);
  });

  it('records the result hash and makes the slot payable', async () => {
    await submit(id, world.alice, '12'.repeat(32));

    const slot = await slotOf(id, world.alice);
    expect(slot.resultHash).toBe(`0x${'12'.repeat(32)}`);
    expect(slot.state).toBe(2);
    expect(await readTask(world, id)).toMatchObject({ submitted: 1, payable_: 1 });
  });

  it('rejects a key that holds no slot', async () => {
    await expect(submit(id, world.bob)).rejects.toThrow('No slot for this key');
  });

  it('rejects a second result for the same slot', async () => {
    await submit(id, world.alice);

    await expect(submit(id, world.alice, '34'.repeat(32))).rejects.toThrow('Result already submitted');
  });

  it('closes at the submit deadline', async () => {
    await at(200);

    await expect(submit(id, world.alice)).rejects.toThrow('Submission is closed');
  });
});

describe('paying an executor', () => {
  let id: string;
  beforeEach(async () => {
    id = await post(world, taskParams(now));
    await claim(id, world.alice);
    await claim(id, world.bob);
    await submit(id, world.alice);
    await submit(id, world.bob);
  });

  it('pays the reward to the address the executor names', async () => {
    await at(300);
    await collect(id, world.alice, world.wallets.alice);

    expect(await balance(world, world.wallets.alice)).toBe(REWARD);
    expect((await slotOf(id, world.alice)).state).toBe(4);
  });

  it('pays each executor once and leaves the contract empty', async () => {
    await at(300);
    await collect(id, world.alice, world.wallets.alice);
    await collect(id, world.bob, world.wallets.bob);

    await expect(collect(id, world.alice, world.wallets.alice)).rejects.toThrow('Nothing to pay for this slot');
    expect(await balance(world, world.market.escrow)).toBe(0n);
  });

  it('holds the reward until the review deadline', async () => {
    await expect(collect(id, world.alice, world.wallets.alice)).rejects.toThrow('Review is still open');
  });

  it('pays nothing to a key that holds no slot', async () => {
    await at(300);

    await expect(collect(id, world.carol, world.wallets.alice)).rejects.toThrow('No slot for this key');
  });

  it('cannot be redirected: the signature names the recipient', async () => {
    await at(300);
    const signed = await escrowActions.collectPayout(world.alice, world.market, id, world.wallets.alice);
    const redirected = signed.replace(world.wallets.alice.slice(2), world.wallets.bob.slice(2)) as Hex;

    await expect(relay(world, redirected)).rejects.toThrow('Not signed by the executor');
  });

  it("does not pay to the escrow's own address, where the reward would be nobody's", async () => {
    await at(300);

    await expect(collect(id, world.alice, world.market.escrow)).rejects.toThrow('The escrow cannot pay itself');
    expect((await slotOf(id, world.alice)).state).toBe(2);
    await collect(id, world.alice, world.wallets.alice);
    expect(await balance(world, world.wallets.alice)).toBe(REWARD);
  });

  it('leaves the customer nothing to refund when every result is accepted', async () => {
    await at(300);

    await expect(refund(id, world.wallets.customer)).rejects.toThrow('Nothing to refund');
  });
});

describe('rejecting a result', () => {
  let id: string;
  beforeEach(async () => {
    id = await post(world, taskParams(now));
    await claim(id, world.alice);
    await claim(id, world.bob);
    await submit(id, world.alice);
    await submit(id, world.bob);
  });

  it('records the reason and returns that reward to the customer', async () => {
    await reject(id, world.alice);

    const slot = await slotOf(id, world.alice);
    expect(slot.state).toBe(3);
    expect(slot.rejectionHash).toBe(`0x${'ef'.repeat(32)}`);
    await at(300);
    await refund(id, world.wallets.customer);
    await collect(id, world.bob, world.wallets.bob);
    await expect(collect(id, world.alice, world.wallets.alice)).rejects.toThrow('Nothing to pay for this slot');
    expect(await balance(world, world.wallets.customer)).toBe(REWARD);
    expect(await balance(world, world.wallets.bob)).toBe(REWARD);
  });

  it('is open to the customer only', async () => {
    await expect(reject(id, world.alice, world.bob)).rejects.toThrow('Only the customer can reject a result');
  });

  it('closes at the review deadline', async () => {
    await at(300);

    await expect(reject(id, world.alice)).rejects.toThrow('Review is closed');
  });

  it('cannot be applied twice to one result', async () => {
    await reject(id, world.alice);

    await expect(reject(id, world.alice)).rejects.toThrow('Slot has no result under review');
  });
});

describe('closing a task early', () => {
  let id: string;
  beforeEach(async () => {
    id = await post(world, taskParams(now, { slots: 3 }));
  });

  it('pays an executor without waiting for the review deadline', async () => {
    await claim(id, world.alice);
    await submit(id, world.alice);
    await close(id);
    await collect(id, world.alice, world.wallets.alice);

    expect(await balance(world, world.wallets.alice)).toBe(REWARD);
  });

  it('returns the reward for the slots nobody took', async () => {
    await claim(id, world.alice);
    await submit(id, world.alice);
    await close(id);
    await refund(id, world.wallets.customer);

    expect(await balance(world, world.wallets.customer)).toBe(2n * REWARD);
  });

  it('cancels a task nobody has taken', async () => {
    await close(id);
    await refund(id, world.wallets.customer);

    expect(await balance(world, world.wallets.customer)).toBe(3n * REWARD);
    expect(await balance(world, world.market.escrow)).toBe(0n);
  });

  it('is refused while an executor is working on a claimed slot', async () => {
    await claim(id, world.alice);

    await expect(close(id)).rejects.toThrow('An executor is still working on a claimed slot');
  });

  it('is allowed after the submit deadline even if a claimed slot has no result', async () => {
    await claim(id, world.alice);
    await at(200);
    await close(id);
    await refund(id, world.wallets.customer);

    expect(await balance(world, world.wallets.customer)).toBe(3n * REWARD);
  });

  it('stops claims, results and rejections', async () => {
    await claim(id, world.alice);
    await submit(id, world.alice);
    await close(id);

    await expect(claim(id, world.bob)).rejects.toThrow('Task is closed');
    await expect(reject(id, world.alice)).rejects.toThrow('Review is closed');
  });

  it('keeps a rejection made before closing', async () => {
    await claim(id, world.alice);
    await submit(id, world.alice);
    await reject(id, world.alice);
    await close(id);

    await expect(collect(id, world.alice, world.wallets.alice)).rejects.toThrow('Nothing to pay for this slot');
    await refund(id, world.wallets.customer);
    expect(await balance(world, world.wallets.customer)).toBe(3n * REWARD);
  });

  it('is open to the customer only', async () => {
    await expect(close(id, world.alice)).rejects.toThrow('Only the customer can close a task');
  });

  it('happens once', async () => {
    await close(id);

    await expect(close(id)).rejects.toThrow('Task is already closed');
  });

  it('accepts only the results the customer reviewed: a slot taken after signing voids the close', async () => {
    await claim(id, world.alice);
    await submit(id, world.alice);
    const held = await signClose(id);
    // Whoever holds the signed call takes a free slot and hands in a result first.
    await claim(id, world.bob);
    await submit(id, world.bob, '99'.repeat(32));

    await expect(relay(world, held)).rejects.toThrow('The task has changed since the customer reviewed it');
    expect((await readTask(world, id)).closed).toBe(false);
    await reject(id, world.bob);
  });

  it('works later only while the task is as the customer saw it', async () => {
    await claim(id, world.alice);
    await submit(id, world.alice);
    const held = await signClose(id);
    await at(10);

    await relay(world, held);
    expect((await readTask(world, id)).closed).toBe(true);
  });

  it('is refused once the time it was signed for is over', async () => {
    const held = await signClose(id, world.customer, { validFor: 60 });
    await at(61);

    await expect(relay(world, held)).rejects.toThrow('The close has expired');
  });

  it('names the counts even when the customer sends it in person', async () => {
    const own = newKey();
    const fund = await world.relayer.wallet.sendTransaction({
      to: own.address as Hex,
      value: 10n ** 18n,
      account: world.relayer.account,
      chain: world.relayer.wallet.chain,
    });
    await world.anvil.client.waitForTransactionReceipt({ hash: fund });
    const mine = await post(world, taskParams(now, { slots: 3 }), own.account);
    await claim(mine, world.alice);
    await submit(mine, world.alice);
    const sender = { account: own.account, wallet: walletClientOf(world.anvil.network, own.account), client: publicClientOf(world.anvil.network) };
    const direct = (claimed: number, submitted: number) =>
      sendCall(
        sender,
        world.market.escrow,
        encodeFunctionData({ abi: escrowAbi, functionName: 'closeTask', args: [`0x${mine}`, claimed, submitted, BigInt(now + 3600), '0x'] }),
      );

    await expect(direct(0, 0)).rejects.toThrow('The task has changed since the customer reviewed it');
    await direct(1, 1);
    expect((await readTask(world, mine)).closed).toBe(true);
  });
});

describe('refunding the customer', () => {
  let id: string;
  beforeEach(async () => {
    id = await post(world, taskParams(now));
  });

  it('returns the whole deposit when nobody takes the task', async () => {
    await at(300);
    await refund(id, world.wallets.customer);

    expect(await balance(world, world.wallets.customer)).toBe(2n * REWARD);
    expect((await readTask(world, id)).refunded).toBe(true);
  });

  it('returns the reward for a slot that was claimed but never submitted', async () => {
    await claim(id, world.alice);
    await claim(id, world.bob);
    await submit(id, world.bob);
    await at(300);
    await refund(id, world.wallets.customer);

    expect(await balance(world, world.wallets.customer)).toBe(REWARD);
  });

  it('waits for the review deadline', async () => {
    await expect(refund(id, world.wallets.customer)).rejects.toThrow('Review is still open');
  });

  it('happens once', async () => {
    await at(300);
    await refund(id, world.wallets.customer);

    await expect(refund(id, world.wallets.customer)).rejects.toThrow('Already refunded');
  });

  it('is open to the customer only', async () => {
    await at(300);

    await expect(refund(id, world.wallets.alice, world.alice)).rejects.toThrow('Only the customer can take a refund');
  });

  it("does not send the refund to the escrow's own address", async () => {
    await at(300);

    await expect(refund(id, world.market.escrow)).rejects.toThrow('The escrow cannot pay itself');
    expect((await readTask(world, id)).refunded).toBe(false);
    await refund(id, world.wallets.customer);
    expect(await balance(world, world.wallets.customer)).toBe(2n * REWARD);
  });
});

describe('asking for paid results', () => {
  /** Takes `executor` through a task of their own until the contract pays them once. */
  async function earn(executor: Signer) {
    const start = await world.anvil.time();
    const id = await post(world, taskParams(start, { slots: 1 }));
    await claim(id, executor);
    await submit(id, executor);
    await close(id);
    await collect(id, executor, world.wallets.alice);
  }

  const paidOf = (executor: Signer) =>
    world.anvil.client.readContract({
      address: world.market.escrow as Hex,
      abi: escrowAbi,
      functionName: 'paidResults',
      args: [keyOf(executor) as Hex],
    });

  it('keeps the number a task asks for', async () => {
    const id = await post(world, taskParams(now, { minPaid: 2 }));

    expect((await readTask(world, id)).minPaid).toBe(2);
  });

  it('counts a result for its key when the payment is collected', async () => {
    await earn(world.alice);

    expect(await paidOf(world.alice)).toBe(1);
    expect(await paidOf(world.bob)).toBe(0);
  });

  it('does not count a rejected result', async () => {
    const id = await post(world, taskParams(now, { slots: 1 }));
    await claim(id, world.alice);
    await submit(id, world.alice);
    await reject(id, world.alice);
    await close(id);

    expect(await paidOf(world.alice)).toBe(0);
  });

  it('turns away a key nobody has paid from a task that asks for a paid result', async () => {
    const id = await post(world, taskParams(now, { minPaid: 1 }));

    await expect(claim(id, world.alice)).rejects.toThrow('This key has fewer paid results than the task asks for');
  });

  it('takes a key once it has been paid as many times as the task asks for', async () => {
    await earn(world.alice);
    await earn(world.alice);
    const start = await world.anvil.time();
    const id = await post(world, taskParams(start, { minPaid: 2 }));

    await claim(id, world.alice);
    await expect(claim(id, world.bob)).rejects.toThrow('This key has fewer paid results than the task asks for');
  });
});

it('keeps two tasks apart and pays out exactly what was locked', async () => {
  const first = await post(world, taskParams(now, { slots: 2 }));
  const second = await post(world, taskParams(now, { slots: 3, reward: 2n * REWARD }));
  await claim(first, world.alice);
  await claim(second, world.alice);
  await claim(second, world.bob);
  await submit(first, world.alice);
  await submit(second, world.alice);
  await submit(second, world.bob);
  await reject(second, world.bob);
  await at(300);
  await collect(first, world.alice, world.wallets.alice);
  await collect(second, world.alice, world.wallets.alice);
  await refund(first, world.wallets.customer);
  await refund(second, world.wallets.customer);

  expect(await balance(world, world.wallets.alice)).toBe(REWARD + 2n * REWARD);
  expect(await balance(world, world.wallets.customer)).toBe(REWARD + 2n * 2n * REWARD);
  expect(await balance(world, world.market.escrow)).toBe(0n);
});

it('refuses, before sending anything, a call that needs more gas than the sender pays for', async () => {
  const id = await post(world, taskParams(now));
  const data = await escrowActions.claimSlot(world.alice, world.market, id);

  await expect(sendCall(world.relayer, world.market.escrow, data, { gasCap: 30_000n })).rejects.toThrow(/this sender pays for at most 30000/);
  await sendCall(world.relayer, world.market.escrow, data, { gasCap: 400_000n });
  expect((await readTask(world, id)).claimed).toBe(1);
});

it('lets an executor who holds ETH send their own call without a signature', async () => {
  const id = await post(world, taskParams(now));
  const own = newKey();
  const fund = await world.relayer.wallet.sendTransaction({
    to: own.address as Hex,
    value: 10n ** 18n,
    account: world.relayer.account,
    chain: world.relayer.wallet.chain,
  });
  await world.anvil.client.waitForTransactionReceipt({ hash: fund });
  const sender = { account: own.account, wallet: walletClientOf(world.anvil.network, own.account), client: publicClientOf(world.anvil.network) };

  await sendCall(sender, world.market.escrow, encodeFunctionData({ abi: escrowAbi, functionName: 'claimSlot', args: [`0x${id}`, own.address as Hex, '0x'] }));

  expect((await readSlot(world, slotIdOf(id, own.address))).state).toBe(1);
  await expect(
    relay(world, encodeFunctionData({ abi: escrowAbi, functionName: 'claimSlot', args: [`0x${id}`, keyOf(world.alice) as Hex, '0x'] })),
  ).rejects.toThrow('Not signed by the executor');
});

