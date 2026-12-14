// The kinds of work the platform accepts, and the reasons a server gives when
// it flags a task. The numbers go on chain, so they never change meaning: a
// number that is no longer used is never given to anything else.
// Both lists are in the order the site shows them, not in the order of codes.

export type Category = {
  /** The number stored in the escrow contract. */
  code: number;
  id: string;
  title: string;
  description: string;
};

export const CATEGORIES = [
  {
    code: 1,
    id: 'physical-measurement',
    title: 'Physical measurements',
    description: 'Measuring a physical quantity with instruments, on the bench or with a purpose-built setup.',
  },
  {
    code: 2,
    id: 'materials-testing',
    title: 'Materials testing',
    description: 'Mechanical, thermal, electrical or optical tests of material samples the executor obtains or makes.',
  },
  {
    code: 3,
    id: 'electronics',
    title: 'Electronics and embedded systems',
    description: 'Assembling circuits and devices, measuring them and testing how they behave.',
  },
  {
    code: 4,
    id: 'engineering-prototype',
    title: 'Engineering prototypes',
    description: 'Building a prototype from a description and testing it.',
  },
  {
    code: 5,
    id: 'field-observation',
    title: 'Field observations and measurements',
    description: 'Observing or measuring something outdoors or on site, away from the bench.',
  },
  {
    code: 9,
    id: 'astronomy',
    title: 'Astronomy',
    description: 'Observing the sky with a telescope, a camera or another instrument: imaging, photometry, spectroscopy and timing of stars, planets and other objects.',
  },
  {
    code: 7,
    id: 'biology',
    title: 'Biology',
    description:
      'Experiments with microorganisms, cell cultures, plants, fungi and animals, and with biological material. Mammals only if they are laboratory mice or rats.',
  },
  {
    code: 8,
    id: 'chemistry',
    title: 'Chemistry',
    description: 'Synthesis, production and analysis of chemical substances.',
  },
  {
    code: 6,
    id: 'replication',
    title: 'Replication of a published result',
    description: 'Repeating a published experiment in one of the other categories and reporting what came out.',
  },
] as const satisfies readonly Category[];

export type CategoryId = (typeof CATEGORIES)[number]['id'];

export const CATEGORY_IDS = CATEGORIES.map((category) => category.id) as [CategoryId, ...CategoryId[]];

export const categoryById = (id: string): Category | undefined => CATEGORIES.find((c) => c.id === id);

export const categoryByCode = (code: number): Category | undefined => CATEGORIES.find((c) => c.code === code);

export type FlagReason = {
  /** The number stored in the registry contract. */
  code: number;
  id: string;
  title: string;
  /** True for work the platform does not take, false for something else wrong with the task. */
  notTaken: boolean;
};

/** Why a server refuses to show a task. */
export const FLAG_REASONS = [
  { code: 10, id: 'human-subjects', title: 'Research on people', notTaken: true },
  { code: 4, id: 'licence-required', title: 'Needs a licence, a clearance or ethics approval', notTaken: true },
  { code: 5, id: 'weapons-surveillance-intrusion', title: 'Weapons, explosives, surveillance of people or bypassing protection', notTaken: true },
  { code: 6, id: 'not-an-experiment', title: 'Not a scientific or engineering experiment', notTaken: true },
  { code: 7, id: 'needs-shipping-or-advance', title: 'Needs something shipped or money paid in advance', notTaken: true },
  { code: 8, id: 'misleading', title: 'The task does not match its category or its document', notTaken: false },
  { code: 9, id: 'other', title: 'Another reason, given in the note', notTaken: false },
] as const satisfies readonly FlagReason[];

/**
 * Flag reasons no longer given. Until December 2026 the platform did not take
 * work with living organisms (1), chemical synthesis (2), or research on
 * people or animals (3). These numbers stay unused.
 */
export const RETIRED_FLAG_CODES: readonly number[] = [1, 2, 3];

export type FlagReasonId = (typeof FLAG_REASONS)[number]['id'];

export const flagReasonById = (id: string): FlagReason | undefined => FLAG_REASONS.find((r) => r.id === id);

export const flagReasonByCode = (code: number): FlagReason | undefined => FLAG_REASONS.find((r) => r.code === code);
