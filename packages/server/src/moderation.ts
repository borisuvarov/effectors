// Decides whether this server shows a task.
//
// The platform accepts a short list of kinds of work and refuses the rest.
// Nothing on chain enforces that: each server checks every task before showing
// it, and its operator answers for what it shows.
//
// The automatic part is deliberately modest. It checks what a program can
// check for certain (the category, the document, flags from servers the
// operator trusts) and uses a word list only to pick tasks for a person to
// look at. A word list cannot tell a harmless task from a harmful one.

import {
  categoryByCode,
  categoryById,
  flagReasonByCode,
  type FlagRecord,
  type ProtocolDocument,
  type Verdict,
} from '@effectors/protocol';
import type { Decision, TaskRow } from './store.js';

/**
 * How tasks get listed.
 *  - `review`: every task waits for the operator.
 *  - `screen`: a task is listed at once unless the word list picks it out.
 *  - `open`: every valid task is listed at once.
 * In every mode the operator and trusted servers can take a task down.
 */
export type ListingPolicy = 'review' | 'screen' | 'open';

export type Judgement = { verdict: Verdict; reason: string | null };

// Words that suggest work the platform does not accept. A match holds the task
// for the operator; it does not refuse it.
// Each reason has an English pattern and a Russian one, so that a task written
// in Russian is picked out too. In the Russian ones a word starts where no
// Cyrillic letter comes before it: \b and \w know only Latin letters.
const RU = '(?<![а-яё])';
const SCREEN: [reason: string, pattern: RegExp][] = [
  ['research on people', /\b(volunteers?|participants?|human subjects?|survey|questionnaire|patients?|saliva|urine|blood (samples?|donors?))\b/i],
  ['research on people', new RegExp(`${RU}(добровольц|испытуем|опрос|анкет|пациент|слюн|моч[аиу](?![а-яё])|образц[а-яё]* крови|донор[а-яё]* крови)`, 'i')],
  ['mammals other than laboratory mice and rats', /\b(dogs?|puppies|cats|kittens?|rabbits?|monkeys?|primates?|swine|pigs|piglets?|sheep|goats?|cattle|cows?|horses?|hamsters?|guinea pigs?|ferrets?|gerbils?)\b/i],
  ['mammals other than laboratory mice and rats', new RegExp(`${RU}(собак|кошк|котят|кролик|обезьян|примат|свинь|свиней|поросят|морск[а-яё]* свинк|овц|коз[аыуе]|коров|лошад|хомяк|хорьк|хорёк|песчанк)`, 'i')],
  ['weapons, surveillance or bypassing protection', /\b(weapons?|firearms?|explosives?|detonat\w*|ammunition|surveillance|track(ing)? (a |the )?(person|people)|jamm(er|ing)|lock ?pick\w*|bypass\w*|exploit\w*|malware)\b/i],
  ['weapons, surveillance or bypassing protection', new RegExp(`${RU}(оружи|взрывчат|детонат|боеприпас|слежк|глушилк|отмычк|обход[а-яё]* защит|взлом)`, 'i')],
  ['needs something shipped or paid in advance', /\b(ship(ping)? (the |a )?(sample|device|unit)s?|mail (it|them) to|send (it|them) to|postal address|advance payment|prepay\w*)\b/i],
  ['needs something shipped or paid in advance', new RegExp(`${RU}(отправ[а-яё]+ (образ|устройств)|почтов[а-яё]+ адрес|предоплат|аванс)`, 'i')],
  ['not an experiment', /\b(sign up|create an account|register an account|write a review|leave a review|captcha|on (my|our) behalf|pick up|deliver(y)? to)\b/i],
  ['not an experiment', new RegExp(`${RU}(зарегистрир|созда[а-яё]* аккаунт|напиш[а-яё]+ отзыв|капч|от моего имени|достав[а-яё]+ по адресу)`, 'i')],
];

/** Everything in a protocol document a person would read: every field the site shows. Ids are not shown. */
export const textOf = (doc: ProtocolDocument): string =>
  [
    doc.title,
    doc.objective,
    doc.background ?? '',
    ...doc.equipment.flatMap((e) => [e.name, e.specification ?? '']),
    ...doc.materials.flatMap((m) => [m.name, m.quantity ?? '', m.specification ?? '']),
    ...doc.steps.map((s) => s.text),
    ...doc.measurements.flatMap((m) => [m.name, m.unit, m.description ?? '']),
    ...doc.resultFiles.flatMap((f) => [f.description, f.format]),
    ...doc.acceptance,
    ...doc.safety.hazards,
    ...doc.safety.precautions,
    ...(doc.attachments ?? []).flatMap((a) => [a.name, a.mediaType, a.description ?? '']),
  ].join('\n');

/** The first thing in a protocol that a person should look at, or null. */
export function screen(doc: ProtocolDocument): string | null {
  const text = textOf(doc);
  for (const [reason, pattern] of SCREEN) {
    const match = pattern.exec(text);
    if (match) return `mentions "${match[0]}" (${reason})`;
  }
  return null;
}

export type JudgeInput = {
  task: Pick<TaskRow, 'category'>;
  /** The protocol document, if the server has a valid one. */
  protocol: ProtocolDocument | null;
  /** Why the bytes behind the protocol hash are not a valid document, if they are known not to be. */
  badProtocol: string | null;
  flags: FlagRecord[];
  /** Keys of the servers whose flags take a task down here. This server's own key is one of them. */
  trusted: ReadonlySet<string>;
  decision: Decision | null;
  /** Why the task holds what a task taken down here held, or null. */
  takedownTie: string | null;
  policy: ListingPolicy;
};

export function judge(input: JudgeInput): Judgement {
  const { task, protocol } = input;
  const unlisted = (reason: string): Judgement => ({ verdict: 'unlisted', reason });

  if (input.decision === 'hide') return unlisted('hidden by the operator of this server');

  const flag = input.flags.find((f) => input.trusted.has(f.server));
  if (flag) return unlisted(`flagged: ${flagReasonByCode(flag.reason)?.title ?? `reason ${flag.reason}`}`);

  const category = categoryByCode(task.category);
  if (!category) return unlisted(`category ${task.category} is not on the accepted list`);

  if (input.badProtocol !== null) return unlisted(`the protocol document is not valid: ${input.badProtocol}`);
  if (protocol === null) return { verdict: 'pending', reason: 'waiting for the protocol document' };

  if (categoryById(protocol.category)?.code !== task.category) {
    return unlisted(`the task says "${category.id}", its protocol document says "${protocol.category}"`);
  }

  if (input.decision === 'approve') return { verdict: 'listed', reason: null };
  // A takedown is of what was shown, not only of the task it was made on: the
  // same protocol or files under a new task wait for the operator, whatever
  // the policy. Held, not hidden: anyone can list a file of someone else's.
  if (input.takedownTie !== null) return { verdict: 'held', reason: `waiting for the operator of this server: ${input.takedownTie}` };
  if (input.policy === 'open') return { verdict: 'listed', reason: null };
  if (input.policy === 'review') return { verdict: 'held', reason: 'waiting for the operator of this server' };

  const concern = screen(protocol);
  if (concern) return { verdict: 'held', reason: `waiting for the operator of this server: ${concern}` };
  return { verdict: 'listed', reason: null };
}
