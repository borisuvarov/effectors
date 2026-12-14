// Command-line entry: `npm run operator -- <command>` from the repository root,
// or `docker compose exec server npm run -s operator -- <command>` in Docker.
//
// The operator of a server answers for what it shows. This command speaks to
// the operator requests of a running server: the queue of tasks waiting for a
// decision, a task with its protocol, approving, taking down, restoring.
//
// Settings, from the environment:
//
//   EFFECTORS_OPERATOR_TOKEN   the server's operator token
//   EFFECTORS_SERVER_URL       where the server listens; by default
//                              http://127.0.0.1 and EFFECTORS_PORT (3001)

import {
  FLAG_REASONS,
  categoryByCode,
  flagReasonById,
  formatUsdc,
  isHash,
  type DocumentView,
  type ProtocolDocument,
  type TaskDetail,
  type TaskPage,
  type TaskView,
} from '@effectors/protocol';
import { visible } from '@effectors/protocol/node';
import { isPrivateAddress } from './peers.js';

const USAGE = `Usage: npm run operator -- <command>

  queue                          Tasks waiting for your decision.
  list [verdict]                 Tasks with a verdict: listed, held, pending or unlisted. Every task by default.
  show <task>                    A task with its protocol, shown on the site or not.
  approve <task>                 List a task that waits for you.
  hide <task> <reason> [note]    Take a task down here and flag it in the registry, with a reason and a note.
  hide-here <task> <reason> [note]
                                 Take a task down here only, without a flag.
  restore <task>                 Withdraw your decision and your flag.
  purge                          Delete the files of tasks taken down, and of any other task this server no longer
                                 shows, to free the disk. While no other server keeps copies, this deletes the only
                                 one a server had: run npm run backup first. A task shown again takes its files only
                                 from whoever uploads them again, or from another server that kept them.
  reasons                        The reasons a task can be taken down for.
  address                        The address the server sees your request coming from. Asked from another
                                 machine through the proxy, it should be that machine's own address.

<task> is a task id: 64 hex characters, as the site and the queue show it.
Settings: EFFECTORS_OPERATOR_TOKEN, and EFFECTORS_SERVER_URL if the server is not on this machine at port EFFECTORS_PORT.
`;

class UsageError extends Error {}

// A protocol is written by its customer: control characters in it, or
// characters that turn the direction of text, could hide or rewrite lines of
// what the operator is judging. They are shown as their codes instead.
const say = (text: string) => console.log(visible(text));

type Env = Record<string, string | undefined>;

function serverOf(env: Env): { url: string; token: string } {
  const token = env['EFFECTORS_OPERATOR_TOKEN'];
  if (!token) throw new UsageError('Set EFFECTORS_OPERATOR_TOKEN: the token the server was started with');
  const url = (env['EFFECTORS_SERVER_URL'] || `http://127.0.0.1:${env['EFFECTORS_PORT'] || 3001}`).replace(/\/+$/, '');
  return { url, token };
}

async function ask<T>(env: Env, method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> {
  const { url, token } = serverOf(env);
  let response: Response;
  try {
    response = await fetch(`${url}${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`No answer from the server at ${url}: ${error instanceof Error ? (error.cause as Error | undefined)?.message ?? error.message : error}`);
  }
  const text = await response.text();
  let answer: unknown = null;
  try {
    answer = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!response.ok) {
    const message = (answer as { error?: string } | null)?.error ?? text.slice(0, 200);
    throw new Error(`The server answered ${response.status}: ${message}`);
  }
  return answer as T;
}

const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ');

function line(task: TaskView): string {
  const category = categoryByCode(task.category)?.title ?? `category ${task.category}`;
  const reward = `${formatUsdc(BigInt(task.reward))} USDC x ${task.slots}`;
  return [
    `${task.id}`,
    `  ${task.title ?? '(no protocol yet)'}`,
    `  ${category}; ${reward}; first seen ${day(task.firstSeen)} UTC; ${task.verdict}${task.verdictReason ? `: ${task.verdictReason}` : ''}`,
  ].join('\n');
}

function taskId(value: string | undefined): string {
  const id = value?.toLowerCase().replace(/^0x/, '');
  if (!isHash(id)) throw new UsageError('Give a task id: 64 hex characters');
  return id;
}

function reason(value: string | undefined): string {
  if (value === undefined || flagReasonById(value) === undefined) {
    throw new UsageError(`Give a reason: one of ${FLAG_REASONS.map((r) => r.id).join(', ')}`);
  }
  return value;
}

async function list(env: Env, verdict: string | undefined): Promise<void> {
  const tasks: TaskView[] = [];
  let before: string | null = null;
  do {
    const query = new URLSearchParams({ limit: '100' });
    if (verdict) query.set('verdict', verdict);
    if (before) query.set('before', before);
    const page: TaskPage = await ask<TaskPage>(env, 'GET', `/api/operator/tasks?${query}`);
    tasks.push(...page.tasks);
    before = page.next;
  } while (before !== null);
  if (tasks.length === 0) {
    say(verdict === 'held' ? 'No task waits for you.' : 'No tasks.');
    return;
  }
  say(tasks.map(line).join('\n\n'));
}

/**
 * Free text as the lines of one entry. A customer's text can hold line breaks:
 * every line after the first starts with a bar under the entry, so none can
 * pass for a heading or an entry of the command's own.
 */
const entry = (first: string, text: string, pad: string): string => [first + text.split('\n')[0], ...text.split('\n').slice(1).map((more) => `${pad}| ${more}`)].join('\n');

/** Every field of a protocol that the site shows once the task is listed. */
function protocolText(view: DocumentView<ProtocolDocument>): string[] {
  if (view.state !== 'public') {
    const why: Record<string, string> = {
      none: 'nothing on chain points at a protocol',
      missing: 'this server does not have the protocol document yet',
      invalid: `the protocol document is not valid: ${'problem' in view ? view.problem : ''}`,
      sealed: 'sealed',
      hidden: 'hidden',
    };
    return [`Protocol: ${why[view.state]}`];
  }
  const doc = view.document;
  const field = (title: string, value: string | undefined) => (value === undefined ? [] : [entry(`${title}: `, value, '  ')]);
  const items = (title: string, values: string[]) => (values.length === 0 ? [] : [`${title}:`, ...values.map((value) => entry('  - ', value, '    '))]);
  const joined = (...parts: (string | undefined)[]) => parts.filter((part) => part !== undefined && part !== '').join('; ');
  return [
    `Protocol ${view.hash}`,
    ...field('Title', doc.title),
    ...field('Category', doc.category),
    ...field('Objective', doc.objective),
    ...field('Background', doc.background),
    ...field('Estimated hours', doc.estimatedHours?.toString()),
    ...items('Equipment', doc.equipment.map((e) => joined(e.name, e.optional ? 'optional' : undefined, e.specification))),
    ...items('Materials', doc.materials.map((m) => joined(m.name, m.quantity, m.specification))),
    ...items('Steps', doc.steps.map((s) => joined(s.minutes === undefined ? undefined : `${s.minutes} min`, s.text))),
    ...items('Measurements', doc.measurements.map((m) => joined(`${m.name} [${m.unit}]`, `id ${m.id}`, m.description))),
    ...items('Result files', doc.resultFiles.map((f) => joined(f.id, f.required ? 'required' : 'optional', f.format, f.description))),
    ...items('Acceptance', doc.acceptance),
    ...items('Hazards', doc.safety.hazards),
    ...items('Precautions', doc.safety.precautions),
    ...items('Attachments', (doc.attachments ?? []).map((a) => joined(a.name, a.mediaType, `${a.size} bytes`, a.sha256, a.description))),
  ];
}

async function show(env: Env, id: string): Promise<void> {
  const detail = await ask<TaskDetail>(env, 'GET', `/api/operator/tasks/${id}`);
  const flags = detail.flags.map((f) => `  - ${f.reasonTitle ?? `reason ${f.reason}`} from ${f.server}${f.trusted ? ' (trusted here)' : ''}`);
  // The flags come before what the customer wrote, so its length cannot push them out of sight.
  say([line(detail.task), ...(flags.length ? ['', 'Flags:', ...flags] : []), '', ...protocolText(detail.protocol)].join('\n'));
}

async function decide(env: Env, id: string, action: 'approve' | 'restore'): Promise<void> {
  const detail = await ask<TaskDetail>(env, 'POST', `/api/operator/tasks/${id}/${action}`, {});
  say(line(detail.task));
}

async function hide(env: Env, args: string[], publish: boolean): Promise<void> {
  const id = taskId(args[0]);
  const why = reason(args[1]);
  const note = args.slice(2).join(' ') || null;
  const answer = await ask<TaskDetail & { published: boolean; sharing: string[] }>(env, 'POST', `/api/operator/tasks/${id}/hide`, {
    reason: why,
    text: note,
    publish,
  });
  say(line(answer.task));
  if (publish && !answer.published) console.log('Not flagged: this server is not in the registry (EFFECTORS_PUBLIC_URL is empty).');
  else if (publish) console.log('Flagged in the registry.');
  if (answer.sharing.length > 0) {
    // Anyone can list someone else's file: some of these may be honest tasks.
    say(
      [
        `The takedown also covers ${answer.sharing.length} other task${answer.sharing.length === 1 ? '' : 's'} with the same protocol or files.`,
        'A protocol of theirs now waits for you; a file they list in a result is served for them once you approve them:',
        ...answer.sharing.map((other) => `  ${other}`),
      ].join('\n'),
    );
  }
}

async function address(env: Env): Promise<void> {
  const answer = await ask<{ address: string; countedAs: string }>(env, 'GET', '/api/operator/address');
  const counted = answer.countedAs === answer.address ? '' : `, which its rate limits count as ${answer.countedAs}`;
  say(`The server sees this request coming from ${answer.address}${counted}.`);
  if (isPrivateAddress(answer.address)) {
    console.log(
      [
        'That is not a public address. Asked from the server\'s own machine, that is expected. Asked from elsewhere, something',
        'in front of the server hides who is asking, and every visitor shares one rate limit: without EFFECTORS_TRUST_PROXY=1',
        'the server sees its proxy; with it, behind the Caddy of compose.yml, a load balancer or NAT of the provider stands',
        'in front of Caddy.',
      ].join('\n'),
    );
  }
}

async function main(argv: string[], env: Env): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case 'queue':
      return list(env, 'held');
    case 'list':
      return list(env, args[0]);
    case 'show':
      return show(env, taskId(args[0]));
    case 'approve':
      return decide(env, taskId(args[0]), 'approve');
    case 'restore':
      return decide(env, taskId(args[0]), 'restore');
    case 'hide':
      return hide(env, args, true);
    case 'hide-here':
      return hide(env, args, false);
    case 'address':
      return address(env);
    case 'purge': {
      const { files, bytes } = await ask<{ files: number; bytes: number }>(env, 'POST', '/api/operator/purge');
      console.log(`Deleted ${files} file${files === 1 ? '' : 's'}, ${(bytes / 1024 / 1024).toFixed(1)} MiB.`);
      return;
    }
    case 'reasons':
      console.log(FLAG_REASONS.map((r) => `${r.id.padEnd(32)} ${r.title}`).join('\n'));
      return;
    default:
      throw new UsageError('');
  }
}

try {
  await main(process.argv.slice(2), process.env);
} catch (error) {
  if (error instanceof UsageError) {
    if (error.message) console.error(error.message);
    console.error(USAGE);
  } else {
    console.error(visible(error instanceof Error ? error.message : String(error)));
  }
  process.exitCode = 1;
}
