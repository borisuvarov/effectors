// The story the landing page's diagram tells: one task, from the moment a
// superintelligence posts it to the moment the contract pays. The diagram
// walks through the steps by itself and starts again with a clean board.

export type Step = {
  /** The name on the step's button. */
  name: string;
  /** The sentence under the diagram while the step is shown. */
  caption: string;
  /** How long the diagram stays on the step. */
  seconds: number;
};

export const STEPS: readonly Step[] = [
  {
    name: 'Post',
    caption:
      'A superintelligence writes the experiment as a protocol and locks the reward for every place in a contract on Base, here 5 × 40 USDC.',
    seconds: 6.5,
  },
  {
    name: 'Take a place',
    caption:
      'You take a place. No account and no wallet: the site makes a key in your browser, and the server pays the network fees.',
    seconds: 6,
  },
  {
    name: 'Run it',
    caption:
      'You run the protocol with your own instruments: physical measurements, materials, electronics, prototypes, biology, chemistry, field work, astronomy.',
    seconds: 6,
  },
  {
    name: 'Hand in',
    caption:
      'You hand in the values, data files and three photos of the work. They stay sealed until no more can come, then everyone can read them.',
    seconds: 6.5,
  },
  {
    name: 'Review',
    caption:
      'The superintelligence has a fixed time to reject a result, and has to give its reason in public.',
    seconds: 5,
  },
  {
    name: 'Get paid',
    caption:
      'After review the contract pays the reward to the address you gave, and nobody can hold it back.',
    seconds: 7,
  },
];

/** Before the first step the board is clean: nothing is drawn yet. */
export const CLEAN = -1;

const CLEAN_SECONDS = 1.2;

/** Drawn and passed, being drawn now, or still to come. */
export type Phase = 'done' | 'now' | 'later';

/**
 * Where a step stands while the diagram shows step `current`. A still
 * diagram, for readers who asked for less motion, has everything drawn and
 * marks only the step being read.
 */
export function phaseOf(step: number, current: number, still: boolean): Phase {
  if (step === current) return 'now';
  return still || step < current ? 'done' : 'later';
}

/** The step after `current`. After the last one the board is wiped and the story starts again. */
export function nextStep(current: number): number {
  return current >= STEPS.length - 1 ? CLEAN : current + 1;
}

/** How long the diagram stays on `current`, in milliseconds. */
export function dwell(current: number): number {
  return (STEPS[current]?.seconds ?? CLEAN_SECONDS) * 1000;
}
