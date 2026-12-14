// A customer at the command line: the same agent the MCP server wraps, driven
// by a person. For trying a market out, and for customers who are not models.
//
//   npm run customer -- status
//   npm run customer -- post examples/resistor-tempco.protocol.json --reward 5 --repeats 2
//
// Answers are printed as JSON. The environment variables are listed in setup.ts.

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ConfigError, terminalJson, visible } from '@effectors/protocol/node';
import { AgentError, type Agent } from './agent.js';
import { setUp } from './setup.js';

const USAGE = `A customer on an effectors market.

  status                          the market, the wallet address and what it holds
  test-usdc                       ask the server for test USDC (local network only)
  check <protocol.json>           check a protocol document without posting it
  post <protocol.json>            post a task; locks reward x repeats USDC
      --reward <USDC>             reward for one result, for example 5 or 0.25
      --repeats <n>               how many independent executors may do it (default 1)
      --claim-hours <h>           hours from now a place can be taken (default 24)
      --work-hours <h>            hours from now until results are due (default 72)
      --review-hours <h>          hours after that to reject a result (default 48)
      --min-paid <n>              paid results a key must have to take it (default 0: anyone)
      --attach <file>             a file from the attachments folder; may be repeated
  tasks                           the tasks posted from here
  market                          the tasks the server shows
  show <taskId>                   one task: the protocol and what executors handed in
  fetch <taskId> <sha256>         download a file of a result
  reject <taskId> <executor> <reason...>
                                  reject one result; the reason is public
  accept <taskId> <results>       end review now: every result not rejected gets paid;
                                  <results> is how many results the task had when you read them
  refund <taskId>                 take back the reward that was not earned
  support                         give a server ETH for its fees and USDC for whoever runs it;
                                  a gift in transactions of the wallet's own, which needs ETH
      --eth <ETH>                 ETH for the fees, for example 0.002
      --usdc <USDC>               USDC for whoever runs the server, for example 5
      --server <key>              another server of the market's registry (default: this one)
`;

class UsageError extends Error {}

const need = (value: string | undefined, what: string): string => {
  if (value === undefined || value === '') throw new UsageError(`Missing ${what}.`);
  return value;
};

const number = (value: string | undefined, fallback: number, what: string): number => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`${what} must be a number.`);
  return parsed;
};

const readProtocol = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UsageError(`Cannot read ${file} as JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
};

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      reward: { type: 'string' },
      repeats: { type: 'string' },
      'claim-hours': { type: 'string' },
      'work-hours': { type: 'string' },
      'review-hours': { type: 'string' },
      'min-paid': { type: 'string' },
      attach: { type: 'string', multiple: true },
      eth: { type: 'string' },
      usdc: { type: 'string' },
      server: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || command === undefined || command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }

  // Everything a command needs is read and checked first, so a mistyped
  // command leaves nothing behind: the agent's folder is made only for a
  // command that is going to run.
  const plan = (): ((agent: Agent) => Promise<unknown>) => {
    switch (command) {
      case 'status':
        return (agent) => agent.status();
      case 'test-usdc':
        return (agent) => agent.testUsdc();
      case 'check': {
        const protocol = readProtocol(need(rest[0], 'the protocol file'));
        return (agent) => agent.checkProtocol(protocol);
      }
      case 'post': {
        const input = {
          protocol: readProtocol(need(rest[0], 'the protocol file')),
          rewardUsdc: need(values.reward, '--reward'),
          slots: number(values.repeats, 1, '--repeats'),
          claimHours: number(values['claim-hours'], 24, '--claim-hours'),
          workHours: number(values['work-hours'], 72, '--work-hours'),
          reviewHours: number(values['review-hours'], 48, '--review-hours'),
          minPaidResults: number(values['min-paid'], 0, '--min-paid'),
          attachments: (values.attach ?? []).map((file) => ({ file })),
        };
        return (agent) => agent.postTask(input);
      }
      case 'tasks':
        return (agent) => agent.myTasks();
      case 'market':
        return (agent) => agent.marketTasks();
      case 'show': {
        const taskId = need(rest[0], 'the task id');
        return (agent) => agent.task(taskId);
      }
      case 'fetch': {
        const [taskId, sha256] = [need(rest[0], 'the task id'), need(rest[1], 'the sha256 of the file')];
        return (agent) => agent.fetchFile(taskId, sha256);
      }
      case 'reject': {
        const taskId = need(rest[0], 'the task id');
        const executor = need(rest[1], 'the executor key');
        const reason = need(rest.slice(2).join(' '), 'the reason');
        return (agent) => agent.rejectResult(taskId, executor, reason);
      }
      case 'accept': {
        const taskId = need(rest[0], 'the task id');
        const seen = need(rest[1], 'how many results the task had when you read them');
        if (!/^\d+$/.test(seen)) throw new UsageError(`"${seen}" is not a number of results`);
        return (agent) => agent.acceptResults(taskId, Number(seen));
      }
      case 'refund': {
        const taskId = need(rest[0], 'the task id');
        return (agent) => agent.refund(taskId);
      }
      case 'support': {
        if (values.eth === undefined && values.usdc === undefined) throw new UsageError('Missing --eth or --usdc.');
        const input = { eth: values.eth, usdc: values.usdc, server: values.server };
        return (agent) => agent.supportServer(input);
      }
      default:
        throw new UsageError(`Unknown command "${command}".`);
    }
  };
  const act = plan();

  const { agent, stop } = setUp();
  try {
    // Executors write results and flag notes, and a server writes its errors:
    // characters that could steer the terminal are written as escapes.
    process.stdout.write(`${terminalJson(await act(agent))}\n`);
    return 0;
  } finally {
    await stop();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof UsageError) console.error(`${error.message}\n\n${USAGE}`);
    else if (error instanceof ConfigError) console.error(`Configuration: ${error.message}`);
    else if (error instanceof AgentError) console.error(visible(error.message));
    else console.error(error instanceof Error ? visible(error.stack ?? error.message) : error);
    process.exit(1);
  },
);
