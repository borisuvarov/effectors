// Where an executor stands with a task, and what they can do about it now.

import type { SlotRecord, TaskRecord } from '@effectors/protocol';

/**
 * Seconds to wait past the review deadline before offering the payment. A
 * block's clock can run behind this computer's, and a call the chain refuses
 * costs the person a minute.
 */
export const CLOCK_MARGIN = 15;

export type Stage =
  /** No place taken; one is free and can still be taken. */
  | 'can-take'
  /** No place taken and one is free, but the task asks for more paid results than this key has. */
  | 'needs-record'
  /** No place taken, and none to take. */
  | 'not-open'
  /** Place taken; the result can still be handed in. */
  | 'to-do'
  /** Place taken, no result, and it is too late for one. */
  | 'missed'
  /** Result handed in; the customer may still reject it. */
  | 'in-review'
  /** Result handed in and not rejected; the payment can be collected. */
  | 'to-collect'
  | 'paid'
  | 'rejected';

type Timing = Pick<
  TaskRecord,
  'slots' | 'claimed' | 'claimDeadline' | 'submitDeadline' | 'reviewDeadline' | 'closed' | 'minPaid'
>;

/**
 * `paid` is the number of results the contract has paid the person's key for,
 * or null while it is not known. It matters only to a task that asks for
 * some, and such a task is not offered until the number is known.
 */
export function stageOf(task: Timing, slot: Pick<SlotRecord, 'status'> | null, now: number, paid: number | null = null): Stage {
  if (slot === null) {
    if (task.closed || now >= task.claimDeadline || task.claimed >= task.slots) return 'not-open';
    return task.minPaid > (paid ?? 0) ? 'needs-record' : 'can-take';
  }
  switch (slot.status) {
    case 'claimed':
      return !task.closed && now < task.submitDeadline ? 'to-do' : 'missed';
    case 'submitted':
      return task.closed || now >= task.reviewDeadline + CLOCK_MARGIN ? 'to-collect' : 'in-review';
    case 'paid':
      return 'paid';
    case 'rejected':
      return 'rejected';
  }
}

/** The order of an executor's tasks on their own page: what needs them first. */
export const STAGE_ORDER: readonly Stage[] = ['to-collect', 'to-do', 'in-review', 'paid', 'rejected', 'missed'];
