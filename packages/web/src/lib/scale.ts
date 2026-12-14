// A task's deadlines laid out as a scale, with a pointer at the present.
//
// The stretches between deadlines are drawn equally wide whatever their
// length: a week of review next to an hour for taking the task would
// otherwise leave the hour no room. The pointer moves through each stretch in
// proportion to the time gone.

import { taskPhase, type TaskRecord } from '@effectors/protocol';

export type Stretch = {
  name: string;
  /** What the mark at the end of the stretch means. */
  endLabel: string;
  /** What the time left in the stretch is left for: "3 h" + this. */
  leftFor: string;
  from: number;
  to: number;
};

export type Scale = {
  start: number;
  stretches: Stretch[];
  /** Where the present is, from 0 (start) to 1 (review over); null once the task is finished. */
  pointer: number | null;
  /** Index of the stretch the present is in; null once the task is finished. */
  current: number | null;
};

type Timed = Pick<TaskRecord, 'claimDeadline' | 'submitDeadline' | 'reviewDeadline' | 'closed'> & { firstSeen: number };

export function scaleOf(task: Timed, now: number): Scale {
  const { claimDeadline, submitDeadline, reviewDeadline } = task;
  // A server can first see a task after a deadline of it has passed.
  const start = Math.min(task.firstSeen, claimDeadline);
  const stretches: Stretch[] =
    claimDeadline < submitDeadline
      ? [
          { name: 'Open to take', endLabel: 'Take by', leftFor: 'left to take the task', from: start, to: claimDeadline },
          { name: 'Work', endLabel: 'Hand in by', leftFor: 'left to hand in results', from: claimDeadline, to: submitDeadline },
          { name: 'Review', endLabel: 'Review ends', leftFor: 'of review left', from: submitDeadline, to: reviewDeadline },
        ]
      : [
          {
            name: 'Open to take, work',
            endLabel: 'Take and hand in by',
            leftFor: 'left to take the task and hand in a result',
            from: start,
            to: submitDeadline,
          },
          { name: 'Review', endLabel: 'Review ends', leftFor: 'of review left', from: submitDeadline, to: reviewDeadline },
        ];

  if (task.closed || now >= reviewDeadline) return { start, stretches, pointer: null, current: null };
  const at = Math.max(now, start);
  const current = Math.max(0, stretches.findIndex((stretch) => at < stretch.to));
  const { from, to } = stretches[current]!;
  const within = to > from ? (at - from) / (to - from) : 0;
  return { start, stretches, pointer: (current + within) / stretches.length, current };
}

type Counted = Timed & Pick<TaskRecord, 'slots' | 'claimed' | 'submitted'>;

/**
 * What the scale means for the task right now, in words. The scale itself is
 * drawn by the clock alone. The contract also counts places: a task whose
 * places are all taken is not open, whatever the clock says, and one whose
 * places are all handed in is already in review.
 */
export function nowInWords(task: Counted, now: number, span: (seconds: number) => string): string {
  if (task.closed) return 'The customer ended review early.';
  if (now >= task.reviewDeadline) return 'Review is over.';
  const review = `${span(task.reviewDeadline - now)} of review left.`;
  const handIn = `${span(task.submitDeadline - now)} left to hand in results.`;
  switch (taskPhase(task, now)) {
    case 'open':
      return task.claimDeadline < task.submitDeadline
        ? `${span(task.claimDeadline - now)} left to take the task.`
        : `${span(task.submitDeadline - now)} left to take the task and hand in a result.`;
    case 'working':
      return now < task.claimDeadline ? `Every place is taken. ${handIn}` : handIn;
    case 'review':
      return now < task.submitDeadline ? `No more results can be handed in, so review has begun. ${review}` : review;
    case 'settled':
      return 'Review is over.';
  }
}
