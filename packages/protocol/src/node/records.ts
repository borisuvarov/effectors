// One task, one slot or one key's count, read straight from the contracts.
//
// The copy of the market in reader.ts follows every event since the market
// was deployed: what a server needs, and slow for a program that looks at
// the chain now and then, since a public endpoint gives the events of a few
// hundred blocks per request. These read the contracts' storage now, one
// call each. The contracts list nothing, so they answer only for what is
// named: a task by its id, a slot by its task and its executor.

import type { PublicClient } from 'viem';
import { bytes32, hashOf, hashOrNull, type Hex } from '../bytes.js';
import { SLOT_STATUS, escrowAbi, slotIdOf, type SlotRecord, type TaskRecord } from '../escrow.js';
import { registryAbi } from '../registry.js';

const NO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** A task as the escrow holds it now, in the form the copy of the market gives; null when the escrow has no such task. */
export async function readTask(client: PublicClient, escrow: string, taskId: string, atBlock?: bigint): Promise<TaskRecord | null> {
  const task = await client.readContract({
    address: escrow as Hex,
    abi: escrowAbi,
    functionName: 'getTask',
    args: [bytes32(taskId)],
    ...(atBlock === undefined ? {} : { blockNumber: atBlock }),
  });
  if (task.customer.toLowerCase() === NO_ADDRESS) return null;
  return {
    id: taskId,
    customer: task.customer.toLowerCase(),
    protocolHash: hashOf(task.protocolHash),
    category: task.category,
    reward: task.reward.toString(),
    slots: task.slots,
    claimed: task.claimed,
    submitted: task.submitted,
    payable: task.payable_,
    claimDeadline: Number(task.claimDeadline),
    submitDeadline: Number(task.submitDeadline),
    reviewDeadline: Number(task.reviewDeadline),
    closed: task.closed,
    refunded: task.refunded,
    minPaid: task.minPaid,
  };
}

/** The slot an executor's key holds in a task, as the escrow holds it now; null when it holds none. */
export async function readSlot(client: PublicClient, escrow: string, taskId: string, executor: string): Promise<SlotRecord | null> {
  const id = slotIdOf(taskId, executor.toLowerCase());
  const slot = await client.readContract({ address: escrow as Hex, abi: escrowAbi, functionName: 'getSlot', args: [bytes32(id)] });
  const status = SLOT_STATUS[slot.state] ?? null;
  if (status === null) return null;
  return {
    id,
    taskId: hashOf(slot.taskId),
    executor: slot.executor.toLowerCase(),
    resultHash: hashOrNull(slot.resultHash),
    rejectionHash: hashOrNull(slot.rejectionHash),
    status,
  };
}

/** Results the escrow has paid an executor's key for: the count a task that asks for paid results checks. */
export async function readPaidResults(client: PublicClient, escrow: string, executor: string): Promise<number> {
  return Number(await client.readContract({ address: escrow as Hex, abi: escrowAbi, functionName: 'paidResults', args: [executor as Hex] }));
}

/** The address a server's key announced in the registry; null when the registry does not list it. */
export async function readServerUrl(client: PublicClient, registry: string, server: string): Promise<string | null> {
  const url = await client.readContract({ address: registry as Hex, abi: registryAbi, functionName: 'urlOf', args: [server as Hex] });
  return url === '' ? null : url;
}
